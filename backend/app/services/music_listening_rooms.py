"""Ephemeral, member-scoped household music listening rooms."""
from __future__ import annotations

import math
import secrets
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import LibraryItem, User, utcnow
from app.services import music_library
from app.services.library import LibraryService

MAX_POSITION_SECONDS = 7 * 24 * 60 * 60
ROOM_TTL_SECONDS = 30 * 60
MAX_ROOMS = 128
MAX_PARTICIPANTS = 16
MAX_SUGGESTIONS = 50
ROOM_CODE_LENGTH = 6
ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

# The heartbeat route uses this sentinel so ``track_id: null`` can clear a
# track while an omitted field leaves the published state unchanged.
UNSET = object()

# Kept as a module binding so focused tests can advance it without sleeping.
monotonic = time.monotonic


class MusicRoomError(Exception):
    """Base class for expected room-operation failures."""


class MusicRoomNotFound(MusicRoomError):
    """The room, code, participant, or track is not visible to this caller."""


class MusicRoomForbidden(MusicRoomError):
    """The authenticated participant is not allowed to perform this action."""


class MusicRoomFull(MusicRoomError):
    """The room has reached its bounded participant limit."""


class MusicRoomInvalid(MusicRoomError):
    """The supplied state is outside the room contract."""


@dataclass(frozen=True)
class _PublishedState:
    track_id: str | None
    position_seconds: float
    is_playing: bool
    updated_at: datetime


@dataclass(frozen=True)
class _Suggestion:
    id: str
    track_id: str
    user_id: str
    created_at: datetime


@dataclass
class _Room:
    room_id: str
    code: str
    host_user_id: str
    created_at: datetime
    last_heartbeat_at: datetime
    last_heartbeat_monotonic: float
    state: _PublishedState
    participants: set[str] = field(default_factory=set)
    suggestions: deque[_Suggestion] = field(default_factory=deque)


_rooms: dict[str, _Room] = {}
_codes: dict[str, str] = {}
_lock = threading.RLock()


def clear_rooms() -> None:
    """Drop every in-memory room; intended for process teardown and focused tests."""
    with _lock:
        _rooms.clear()
        _codes.clear()


def _iso(value: datetime) -> str:
    return value.isoformat() + "Z"


def _finite_position(value: Any) -> float:
    if type(value) not in (int, float) or not math.isfinite(value) or not 0 <= value <= MAX_POSITION_SECONDS:
        raise MusicRoomInvalid("Position must be finite and within the supported range")
    return float(value)


def _active_user(db: Session, user_id: str) -> User | None:
    user = db.get(User, user_id, populate_existing=True)
    return user if user is not None and user.is_active else None


def _visible_track(db: Session, user: User, track_id: str | None):
    if not isinstance(track_id, str) or not track_id:
        return None
    item = LibraryService(db).get_item(track_id, user)
    if item is None or item.kind not in ("track", "audio") or item.status == "missing":
        return None
    return item


def _new_code() -> str:
    return "".join(secrets.choice(ROOM_CODE_ALPHABET) for _ in range(ROOM_CODE_LENGTH))


def _remove_locked(room_id: str) -> None:
    room = _rooms.pop(room_id, None)
    if room is not None:
        _codes.pop(room.code, None)


def _prune_locked(now: float) -> None:
    expired = [
        room_id for room_id, room in _rooms.items()
        if now - room.last_heartbeat_monotonic >= ROOM_TTL_SECONDS
    ]
    for room_id in expired:
        _remove_locked(room_id)


class MusicListeningRoomService:
    """Own the process-local room registry and re-check all media visibility."""

    def __init__(self, db: Session) -> None:
        self.db = db

    def _caller(self, user: User) -> User:
        current = _active_user(self.db, user.id)
        if current is None:
            raise MusicRoomNotFound("Listening room not found")
        return current

    def _room_member(self, room_id: str, user: User, *, host_only: bool = False) -> tuple[_Room, User, User]:
        room = _rooms.get(room_id)
        if room is None:
            raise MusicRoomNotFound("Listening room not found")
        caller = self._caller(user)
        if caller.id not in room.participants:
            raise MusicRoomNotFound("Listening room not found")
        host = _active_user(self.db, room.host_user_id)
        if host is None:
            _remove_locked(room.room_id)
            raise MusicRoomNotFound("Listening room not found")
        if host_only and caller.id != host.id:
            raise MusicRoomForbidden("Only the room host may perform this action")
        return room, caller, host

    def _track_for_host(self, host: User, track_id: str | None):
        if track_id is None:
            return None
        item = _visible_track(self.db, host, track_id)
        if item is None:
            raise MusicRoomNotFound("Music track not found")
        return item

    def _snapshot_locked(self, room: _Room, caller: User, host: User) -> dict[str, Any]:
        track = None
        position = 0.0
        is_playing = False
        if room.state.track_id is not None:
            # A room never becomes a playback grant. Both sides of the
            # visibility boundary are checked again before any track metadata,
            # ID, artwork, or stream URL is materialized.
            host_item = _visible_track(self.db, host, room.state.track_id)
            caller_item = _visible_track(self.db, caller, room.state.track_id)
            if host_item is not None and caller_item is not None:
                track = music_library.manifests(self.db, caller, [caller_item])[0]
                position = room.state.position_seconds
                is_playing = room.state.is_playing

        # Polling a room should not cost a metadata query per suggestion. Fetch
        # the bounded sets once and recheck all three viewers before projecting.
        suggestions: list[dict[str, Any]] = []
        if room.suggestions:
            author_ids = {entry.user_id for entry in room.suggestions}
            item_ids = {entry.track_id for entry in room.suggestions}
            authors = {row.id: row for row in self.db.scalars(
                select(User).where(User.id.in_(author_ids), User.is_active.is_(True))
                .execution_options(populate_existing=True)
            )}
            items = {row.id: row for row in self.db.scalars(
                select(LibraryItem).where(
                    LibraryItem.id.in_(item_ids), LibraryItem.kind.in_(("track", "audio")),
                    LibraryItem.status != "missing", LibraryService.visible_predicate(host),
                    LibraryService.visible_predicate(caller),
                ).execution_options(populate_existing=True)
            )}
            visible = [
                entry for entry in room.suggestions
                if entry.user_id in authors and entry.track_id in items
                and LibraryService.can_view(items[entry.track_id], authors[entry.user_id])
            ]
            manifests = music_library.manifests(self.db, caller, [items[entry.track_id] for entry in visible])
            suggestions = [
                {"id": entry.id, "track": manifest, "created_at": _iso(entry.created_at)}
                for entry, manifest in zip(visible, manifests, strict=True)
            ]

        now = monotonic()
        remaining = max(0.0, ROOM_TTL_SECONDS - (now - room.last_heartbeat_monotonic))
        expires_at = utcnow() + timedelta(seconds=remaining)
        return {
            "room_id": room.room_id,
            "track": track,
            "position_seconds": position,
            "is_playing": is_playing,
            "updated_at": _iso(room.state.updated_at),
            "expires_at": _iso(expires_at),
            "suggestions": suggestions,
        }

    def create(
        self,
        user: User,
        *,
        track_id: str | None = None,
        position_seconds: float = 0,
        is_playing: bool = False,
    ) -> dict[str, Any]:
        with _lock:
            host = self._caller(user)
            self._track_for_host(host, track_id)
            position = _finite_position(position_seconds) if track_id is not None else 0.0
            playing = is_playing if track_id is not None else False
            if type(playing) is not bool:
                raise MusicRoomInvalid("is_playing must be a boolean")
            now_mono = monotonic()
            _prune_locked(now_mono)
            if len(_rooms) >= MAX_ROOMS:
                oldest = min(_rooms.values(), key=lambda value: value.last_heartbeat_monotonic)
                _remove_locked(oldest.room_id)
            for _ in range(20):
                code = _new_code()
                if code not in _codes:
                    break
            else:  # pragma: no cover - unreachable with the bounded alphabet
                raise MusicRoomInvalid("Could not allocate a room code")
            now = utcnow()
            room = _Room(
                room_id=str(uuid.uuid4()), code=code, host_user_id=host.id,
                created_at=now, last_heartbeat_at=now, last_heartbeat_monotonic=now_mono,
                state=_PublishedState(track_id, position, playing, now),
                participants={host.id},
            )
            _rooms[room.room_id] = room
            _codes[room.code] = room.room_id
            return {
                "room_id": room.room_id,
                "code": room.code,
                "role": "host",
                "snapshot": self._snapshot_locked(room, host, host),
            }

    def join(self, user: User, code: str) -> dict[str, Any]:
        with _lock:
            _prune_locked(monotonic())
            room_id = _codes.get(code.strip().upper() if isinstance(code, str) else "")
            room = _rooms.get(room_id) if room_id else None
            if room is None:
                raise MusicRoomNotFound("Listening room not found")
            caller = self._caller(user)
            host = _active_user(self.db, room.host_user_id)
            if host is None:
                _remove_locked(room.room_id)
                raise MusicRoomNotFound("Listening room not found")
            if caller.id not in room.participants:
                if len(room.participants) >= MAX_PARTICIPANTS:
                    raise MusicRoomFull("Listening room is full")
                room.participants.add(caller.id)
            role = "host" if caller.id == host.id else "follower"
            return {"room_id": room.room_id, "role": role, "snapshot": self._snapshot_locked(room, caller, host)}

    def snapshot(self, user: User, room_id: str) -> dict[str, Any]:
        with _lock:
            _prune_locked(monotonic())
            room, caller, host = self._room_member(room_id, user)
            return self._snapshot_locked(room, caller, host)

    def publish_state(
        self,
        user: User,
        room_id: str,
        *,
        track_id: str | None,
        position_seconds: float,
        is_playing: bool,
    ) -> dict[str, Any]:
        with _lock:
            _prune_locked(monotonic())
            room, caller, host = self._room_member(room_id, user, host_only=True)
            self._track_for_host(host, track_id)
            position = _finite_position(position_seconds) if track_id is not None else 0.0
            if type(is_playing) is not bool:
                raise MusicRoomInvalid("is_playing must be a boolean")
            now = utcnow()
            room.state = _PublishedState(track_id, position, is_playing if track_id is not None else False, now)
            room.last_heartbeat_at = now
            room.last_heartbeat_monotonic = monotonic()
            return self._snapshot_locked(room, caller, host)

    def heartbeat(
        self,
        user: User,
        room_id: str,
        *,
        track_id: str | None | object = UNSET,
        position_seconds: float | object = UNSET,
        is_playing: bool | object = UNSET,
    ) -> dict[str, Any]:
        with _lock:
            _prune_locked(monotonic())
            room, caller, host = self._room_member(room_id, user, host_only=True)
            next_track = room.state.track_id if track_id is UNSET else track_id
            if next_track is not None and not isinstance(next_track, str):
                raise MusicRoomInvalid("track_id must be a string or null")
            self._track_for_host(host, next_track)
            next_position = room.state.position_seconds if position_seconds is UNSET else _finite_position(position_seconds)
            next_playing = room.state.is_playing if is_playing is UNSET else is_playing
            if type(next_playing) is not bool:
                raise MusicRoomInvalid("is_playing must be a boolean")
            if next_track is None:
                next_position, next_playing = 0.0, False
            now = utcnow()
            room.state = _PublishedState(next_track, next_position, next_playing, now)
            room.last_heartbeat_at = now
            room.last_heartbeat_monotonic = monotonic()
            return self._snapshot_locked(room, caller, host)

    def suggest(self, user: User, room_id: str, track_id: str) -> dict[str, Any]:
        with _lock:
            _prune_locked(monotonic())
            room, caller, host = self._room_member(room_id, user)
            if caller.id == host.id:
                raise MusicRoomForbidden("Only followers may suggest a song")
            if _visible_track(self.db, caller, track_id) is None or _visible_track(self.db, host, track_id) is None:
                raise MusicRoomNotFound("Music track not found")
            if len(room.suggestions) >= MAX_SUGGESTIONS:
                room.suggestions.popleft()
            suggestion = _Suggestion(str(uuid.uuid4()), track_id, caller.id, utcnow())
            room.suggestions.append(suggestion)
            return {
                "id": suggestion.id,
                "snapshot": self._snapshot_locked(room, caller, host),
            }

    def end(self, user: User, room_id: str) -> None:
        with _lock:
            _prune_locked(monotonic())
            room, _caller, _host = self._room_member(room_id, user, host_only=True)
            _remove_locked(room.room_id)
