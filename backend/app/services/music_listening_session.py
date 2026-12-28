"""Durable, member-owned music listening sessions (ADR 0026)."""
from __future__ import annotations

import json
import math
from dataclasses import dataclass, replace
from datetime import datetime
from typing import Any, Literal

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.models import LibraryItem, MusicCastTicket, MusicListeningSession, MusicQueueHistory, User, utcnow
from app.music_schemas import MusicTrack
from app.persistence import write_transaction
from app.services import music_library
from app.services import music_queue_entries, music_queue_history as history
from app.services.library import LibraryService

MAX_ENTRIES = 5_000
MAX_POSITION_SECONDS = 7 * 24 * 60 * 60
RepeatMode = Literal["off", "all", "one"]


class MusicListeningSessionConflict(Exception):
    """The submitted revision no longer names the member's current session."""


class MusicListeningSessionInvalid(ValueError):
    pass


@dataclass(frozen=True)
class ListeningSession:
    revision: int
    queue: list[MusicTrack]
    current_index: int | None
    position_seconds: float
    repeat: RepeatMode
    shuffle: bool
    active_output: dict[str, str]
    updated_at: datetime | None
    removed_count: int = 0
    dirty: bool = False
    entries: list[dict] = None  # type: ignore[assignment]
    entry_index: int | None = None
    unavailable_policy: str = "skip"
    occurrence_ids: list[str] | None = None
    queue_generation: int | None = None
    undo_summary: str | None = None
    queue_edited: bool | None = None
    retained: list[int] | None = None


def _browser_output(value: Any) -> dict[str, str]:
    return {"kind": "browser"}


def _finite_position(value: Any) -> float:
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
        return 0.0
    return min(float(value), MAX_POSITION_SECONDS)


def _repeat(value: Any) -> RepeatMode:
    return value if value in ("off", "all", "one") else "off"


def _visible_items(db: Session, user: User, values: Any) -> tuple[list[LibraryItem], list[bool]]:
    """Return each currently visible track in stored order, including duplicates."""
    raw = list(values) if isinstance(values, list) else []
    ids = [value for value in raw if isinstance(value, str)]
    unique = list(dict.fromkeys(ids))
    if not unique:
        return [], [False] * len(raw)
    rows = list(db.scalars(select(LibraryItem).where(
        LibraryItem.id.in_(unique), LibraryItem.kind.in_(("track", "audio")), LibraryItem.status != "missing",
        LibraryService.visible_predicate(user),
    ).execution_options(populate_existing=True)))
    by_id = {row.id: row for row in rows}
    present = [isinstance(value, str) and value in by_id for value in raw]
    return [by_id[value] for value in raw if isinstance(value, str) and value in by_id], present


def _canonical(
    db: Session,
    user: User,
    values: Any,
    *,
    revision: int,
    current_index: Any,
    position_seconds: Any,
    repeat: Any,
    shuffle: Any,
    updated_at: datetime | None,
    active_output: Any = None,
    entries: Any = None,
    entry_index: Any = None,
    unavailable_policy: Any = "skip",
) -> ListeningSession:
    if isinstance(entries, list):
        policy = unavailable_policy if unavailable_policy in ("skip", "wait") else "skip"
        source_entries, source_indices = music_queue_entries.valid_refs_with_indices(entries)
        selected_entry = entry_index if isinstance(entry_index, int) and 0 <= entry_index < len(entries) else (current_index if isinstance(current_index, int) and 0 <= current_index < len(entries) else (source_indices[0] if source_indices else None))
        resolved = music_queue_entries.resolve(db, user, entries, policy=policy, active_entry=selected_entry)
        remapped_entry = None
        if resolved.retained_original_indices:
            if selected_entry in resolved.retained_original_indices:
                remapped_entry = resolved.retained_original_indices.index(selected_entry)
            else:
                remapped_entry = 0
        selected_index = resolved.playable_track_offsets.get(selected_entry) if selected_entry is not None else None
        if selected_index is not None:
            selected_tracks = resolved.entries[remapped_entry].get("tracks", []) if remapped_entry is not None else []
            selected_id = values[current_index] if isinstance(values, list) and isinstance(current_index, int) and 0 <= current_index < len(values) and isinstance(values[current_index], str) else None
            intra = next((index for index, track in enumerate(selected_tracks) if track.id == selected_id), None)
            if intra is None:
                intra = max(0, min((current_index if isinstance(current_index, int) else selected_index) - selected_index, len(selected_tracks) - 1))
            selected_index += intra
        position = _finite_position(position_seconds) if selected_index is not None else 0.0
        if selected_index is not None:
            duration = resolved.tracks[selected_index].duration
            if type(duration) in (int, float) and math.isfinite(duration) and duration >= 0:
                position = min(position, float(duration))
        return ListeningSession(revision, resolved.tracks, selected_index, position,
                                _repeat(repeat), bool(shuffle), active_output if isinstance(active_output, dict) else _browser_output(None), updated_at,
                                len(source_entries) - len(resolved.entries), False, resolved.entries, remapped_entry, policy, retained=resolved.retained_original_indices)
    raw = list(values) if isinstance(values, list) else []
    items, present = _visible_items(db, user, raw)
    tracks = music_library.manifests(db, user, items)
    old_index = current_index if isinstance(current_index, int) and not isinstance(current_index, bool) else None
    selected_survives = old_index is not None and 0 <= old_index < len(raw) and present[old_index]
    if tracks:
        selected_index = sum(present[:old_index]) if selected_survives else 0
        selected_index = min(selected_index, len(tracks) - 1)
    else:
        selected_index = None
    position = _finite_position(position_seconds)
    if not selected_survives:
        position = 0.0
    elif selected_index is not None:
        duration = tracks[selected_index].duration
        if type(duration) in (int, float) and math.isfinite(duration) and duration >= 0:
            position = min(position, float(duration))
    mode = _repeat(repeat)
    shuffled = shuffle if isinstance(shuffle, bool) else False
    return ListeningSession(
        revision=revision, queue=tracks, current_index=selected_index, position_seconds=position,
        repeat=mode, shuffle=shuffled, active_output=active_output if isinstance(active_output, dict) else _browser_output(None), updated_at=updated_at,
        removed_count=len(raw) - len(tracks), entries=[{"kind": "track", "item_id": track.id, "state": "playable", "tracks": [track]} for track in tracks], entry_index=selected_index, unavailable_policy="skip",
        retained=[i for i, keep in enumerate(present) if keep],
    )


def _safe_output(db: Session, user: User, row: MusicListeningSession, session: ListeningSession, output: Any) -> dict[str, Any]:
    """Project only live, owner-bound descriptors on both reads and replacements."""
    if not isinstance(output, dict) or output.get("kind") != "sonos":
        return _browser_output(None)
    ticket_id = output.get("ticket_id")
    ticket = db.get(MusicCastTicket, ticket_id) if isinstance(ticket_id, str) else None
    if (ticket is None or ticket.user_id != user.id or ticket.expires_at <= utcnow()
            or ticket.speaker_id != output.get("speaker_id")
            or not isinstance(ticket.item_ids, list) or not ticket.item_ids):
        return _browser_output(None)
    indices = output.get("queue_indices")
    ids = [track.id for track in session.queue]
    # Without persistent occurrence IDs even a matching subset may refer to a different duplicate.
    if (row.item_ids != ids or (row.queue_entries and row.queue_entries != music_queue_entries.valid_refs(session.entries))
            or row.unavailable_policy != session.unavailable_policy
            or not isinstance(indices, list) or len(indices) != len(ticket.item_ids)
            or not all(type(index) is int and 0 <= index < len(ids) for index in indices)
            or any(left >= right for left, right in zip(indices, indices[1:]))
            or [ids[index] for index in indices] != ticket.item_ids):
        return _browser_output(None)
    return {"kind": "sonos", "ticket_id": ticket.id, "speaker_id": ticket.speaker_id, "queue_indices": indices}


def _normalized(db: Session, user: User, row: MusicListeningSession) -> ListeningSession:
    stored_entries = row.queue_entries if isinstance(row.queue_entries, list) and row.queue_entries else None
    session = _canonical(
        db, user, row.item_ids, revision=row.revision, current_index=row.current_index,
        position_seconds=row.position_seconds, repeat=row.repeat, shuffle=row.shuffle, updated_at=row.updated_at, active_output=row.active_output,
        entries=stored_entries, entry_index=row.entry_index, unavailable_policy=row.unavailable_policy,
    )
    session = replace(session, active_output=_safe_output(db, user, row, session, row.active_output))
    item_ids = [track.id for track in session.queue]
    dirty = (
        (list(row.item_ids) if isinstance(row.item_ids, list) else []) != item_ids
        or row.current_index != session.current_index
        or row.position_seconds != session.position_seconds
        or row.repeat != session.repeat
        or row.shuffle is not session.shuffle
        or row.active_output != session.active_output
        or row.queue_entries != music_queue_entries.valid_refs(session.entries)
        or row.entry_index != session.entry_index
        or row.unavailable_policy != session.unavailable_policy
    )
    return replace(session, dirty=dirty)


def _empty() -> ListeningSession:
    return ListeningSession(0, [], None, 0.0, "off", False, {"kind": "browser"}, None, entries=[], entry_index=None, unavailable_policy="skip")


class MusicListeningSessionService:
    def __init__(self, db: Session) -> None:
        self.db = db

    def _record(self, user: User, row: MusicListeningSession, session: ListeningSession,
                supplied: list[str | None] | None = None, *, reset: bool = False) -> ListeningSession:
        if not history.available(self.db):
            return session
        try:
            aligned = [supplied[i] for i in session.retained or []] if supplied is not None else None
        except IndexError as error:
            raise MusicListeningSessionInvalid("Occurrence IDs must align with the queue") from error
        try:
            ids, generation, summary, queue_edited = history.record(
                self.db, user, session.revision, music_queue_entries.valid_refs(row.queue_entries),
                row.unavailable_policy, music_queue_entries.valid_refs(session.entries),
                session.unavailable_policy, aligned, reset=reset or bool(session.removed_count),
            )
        except ValueError as error:
            raise MusicListeningSessionInvalid(str(error)) from error
        return replace(session, occurrence_ids=ids, queue_generation=generation, undo_summary=summary,
                       queue_edited=queue_edited)

    def read(self, user: User) -> ListeningSession:
        """Read the current safe session, atomically pruning stored items that lost visibility."""
        while True:
            row = self.db.get(MusicListeningSession, user.id, populate_existing=True)
            if row is None:
                return _empty()
            session = _normalized(self.db, user, row)
            if not session.dirty:
                if not history.available(self.db):
                    return session
                state = self.db.get(MusicQueueHistory, user.id, populate_existing=True)
                ids = history.ids_for(state, session.revision, len(session.entries))
                if state and ids is not None:
                    return replace(session, occurrence_ids=ids, queue_generation=state.generation,
                                   undo_summary=history.summary(state), queue_edited=history.queue_edited(state))
                # First access after upgrade or an unobserved older-binary write.
                with write_transaction(self.db, name="music_queue_seed"):
                    row = self.db.get(MusicListeningSession, user.id, populate_existing=True)
                    if row and row.revision == session.revision:
                        state = self.db.get(MusicQueueHistory, user.id, populate_existing=True)
                        if history.ids_for(state, row.revision, len(session.entries)) is None:
                            return self._record(user, row, session, reset=True)
                continue
            now = utcnow()
            with write_transaction(self.db, name="music_listening_session_prune"):
                prior_output = row.active_output if isinstance(row.active_output, dict) else {}
                claimed = self.db.execute(update(MusicListeningSession).where(
                    MusicListeningSession.user_id == user.id, MusicListeningSession.revision == row.revision,
                ).values(
                    revision=MusicListeningSession.revision + 1,
                    item_ids=[track.id for track in session.queue], current_index=session.current_index,
                    position_seconds=session.position_seconds, repeat=session.repeat, shuffle=session.shuffle,
                    active_output=session.active_output, updated_at=now,
                    queue_entries=music_queue_entries.valid_refs(session.entries), entry_index=session.entry_index, unavailable_policy=session.unavailable_policy,
                ).execution_options(synchronize_session=False)).rowcount
                if claimed and prior_output.get("kind") == "sonos" and session.active_output.get("kind") != "sonos" and isinstance(prior_output.get("ticket_id"), str):
                    self.db.execute(update(MusicCastTicket).where(
                        MusicCastTicket.id == prior_output["ticket_id"], MusicCastTicket.user_id == user.id,
                    ).values(expires_at=now))
                if claimed:
                    return self._record(user, row, replace(session, revision=session.revision + 1, updated_at=now, dirty=False))
            self.db.expire_all()

    def replace(
        self,
        user: User,
        *,
        base_revision: int,
        item_ids: list[str],
        current_index: int | None,
        position_seconds: float,
        repeat: RepeatMode,
        shuffle: bool,
        entries: list[dict] | None = None,
        entry_index: int | None = None,
        unavailable_policy: str = "skip",
        occurrence_ids: list[str | None] | None = None,
        acknowledged_output_ticket: str | None = None,
    ) -> ListeningSession:
        if occurrence_ids is not None and len(occurrence_ids) != len(entries if entries is not None else item_ids):
            raise MusicListeningSessionInvalid("Occurrence IDs must align with the queue")
        if entries is None and current_index is not None and (current_index < 0 or current_index >= len(item_ids)):
            raise MusicListeningSessionInvalid("Current track is outside the queue")
        if entries is None and not item_ids and current_index is not None:
            raise MusicListeningSessionInvalid("An empty queue has no current track")
        if entries is not None and entry_index is not None and entry_index >= len(entries):
            raise MusicListeningSessionInvalid("Current queue entry is outside the queue")
        if type(position_seconds) not in (int, float) or not math.isfinite(position_seconds) or not 0 <= position_seconds <= MAX_POSITION_SECONDS:
            raise MusicListeningSessionInvalid("Position must be finite and within the supported range")
        if repeat not in ("off", "all", "one"):
            raise MusicListeningSessionInvalid("Unknown repeat mode")
        now = utcnow()
        with write_transaction(self.db, name="music_listening_session_replace"):
            row = self.db.get(MusicListeningSession, user.id, populate_existing=True)
            if row is None:
                if base_revision != 0:
                    raise MusicListeningSessionConflict
                revision = 1
                row = MusicListeningSession(user_id=user.id, revision=revision)
                self.db.add(row)
            else:
                claimed = self.db.execute(update(MusicListeningSession).where(
                    MusicListeningSession.user_id == user.id, MusicListeningSession.revision == base_revision,
                ).values(revision=MusicListeningSession.revision + 1).execution_options(synchronize_session=False)).rowcount
                if not claimed:
                    raise MusicListeningSessionConflict
                revision = row.revision + 1
            # Revalidate after writer admission. Hidden, deleted, and stale legacy IDs are pruned without ever
            # returning their old metadata; duplicates and the surviving selected entry retain their order.
            session = _canonical(
                self.db, user, item_ids, revision=revision, current_index=current_index,
                position_seconds=position_seconds, repeat=repeat, shuffle=shuffle, updated_at=now,
                entries=entries, entry_index=entry_index, unavailable_policy=unavailable_policy,
            )
            prior_output = row.active_output if isinstance(row.active_output, dict) else {"kind": "browser"}
            if prior_output.get("kind") == "sonos" and prior_output.get("ticket_id") != acknowledged_output_ticket:
                row.active_output = _safe_output(self.db, user, row, session, prior_output)
                if row.active_output["kind"] != "sonos" and isinstance(prior_output.get("ticket_id"), str):
                    self.db.execute(update(MusicCastTicket).where(
                        MusicCastTicket.id == prior_output["ticket_id"], MusicCastTicket.user_id == user.id,
                    ).values(expires_at=now))
            else:
                row.active_output = {"kind": "browser"}
            session = self._record(user, row, session, occurrence_ids)
            row.revision = revision
            row.item_ids = [track.id for track in session.queue]
            row.queue_entries = music_queue_entries.valid_refs(session.entries)
            row.entry_index = session.entry_index
            row.unavailable_policy = session.unavailable_policy
            row.current_index = session.current_index
            row.position_seconds = session.position_seconds
            row.repeat = session.repeat
            row.shuffle = session.shuffle
            row.updated_at = now
        return replace(session, active_output=row.active_output if isinstance(row.active_output, dict) else _browser_output(None))

    def acknowledge_sonos(self, user: User, *, base_revision: int, output: dict[str, Any]) -> ListeningSession:
        """Commit a credential-free output descriptor after the speaker has acknowledged playback."""
        with write_transaction(self.db, name="music_listening_session_sonos"):
            now = utcnow()
            row = self.db.get(MusicListeningSession, user.id, populate_existing=True)
            # Speaker I/O runs outside the writer slot. Re-read the grant even
            # when the issuing request still holds the original ORM instance.
            ticket_id = output.get("ticket_id")
            if not isinstance(ticket_id, str):
                raise MusicListeningSessionConflict
            ticket = self.db.get(MusicCastTicket, ticket_id, populate_existing=True)
            if ticket is None:
                # Conflict cleanup expires the issuing request's ticket. Detach
                # the deleted instance so that cleanup cannot update a missing row.
                stale = self.db.identity_map.get(self.db.identity_key(MusicCastTicket, ticket_id))
                if stale is not None:
                    self.db.expunge(stale)
                raise MusicListeningSessionConflict
            if (row is None or row.revision != base_revision or ticket.user_id != user.id or ticket.expires_at <= utcnow()
                    or ticket.speaker_id != output.get("speaker_id")):
                raise MusicListeningSessionConflict
            row.revision += 1
            row.active_output = output
            row.updated_at = now
            session = _normalized(self.db, user, row)
            if session.active_output != output:
                raise MusicListeningSessionConflict
            return self._record(user, row, session)

    def undo(self, user: User, *, base_revision: int, queue_generation: int) -> ListeningSession:
        with write_transaction(self.db, name="music_queue_undo"):
            row = self.db.get(MusicListeningSession, user.id, populate_existing=True)
            if not row or row.revision != base_revision or not history.available(self.db):
                raise MusicListeningSessionConflict
            state = self.db.get(MusicQueueHistory, user.id, populate_existing=True)
            if not state or state.generation != queue_generation or state.revision != base_revision:
                raise MusicListeningSessionConflict
            live = _normalized(self.db, user, row)
            if live.dirty or live.active_output.get("kind") != "browser":
                raise MusicListeningSessionConflict
            ids = history.ids_for(state, base_revision, len(live.entries))
            prior = history.inverse(state)
            if ids is None or not prior:
                if state.change_kind:
                    state.inverse = state.change_kind = None
                else:
                    raise MusicListeningSessionConflict
            else:
                result = self._restore(user, row, state, live, ids, prior)
                if result is not None:
                    return result
        raise MusicListeningSessionConflict

    def _restore(self, user: User, row: MusicListeningSession, state: MusicQueueHistory,
                 live: ListeningSession, ids: list[str], prior: dict) -> ListeningSession | None:
        if live.entry_index is None or live.current_index is None:
            raise MusicListeningSessionConflict
        selected = ids[live.entry_index]
        if selected not in prior["ids"]:
            raise MusicListeningSessionConflict
        target = prior["ids"].index(selected)
        if history.identity(live.entries[live.entry_index]) != history.identity(prior["entries"][target]):
            raise MusicListeningSessionConflict
        restored = _canonical(
            self.db, user, row.item_ids, revision=live.revision + 1, current_index=live.current_index,
            position_seconds=live.position_seconds, repeat=live.repeat, shuffle=live.shuffle,
            updated_at=utcnow(), entries=prior["entries"], entry_index=target, unavailable_policy=prior["policy"],
        )
        if restored.removed_count:
            # Commit invalidation even though the session itself is unchanged.
            state.inverse = state.change_kind = None
            return None
        if restored.unavailable_policy == "wait" and any(
            entry["state"] != "playable" for entry in restored.entries[:target]
        ):
            raise MusicListeningSessionConflict
        if (
            restored.current_index is None or
            restored.queue[restored.current_index].id != live.queue[live.current_index].id
        ):
            raise MusicListeningSessionConflict
        row.revision = state.revision = state.generation = restored.revision
        row.queue_entries = prior["entries"]
        row.item_ids = [track.id for track in restored.queue]
        row.current_index = restored.current_index
        row.entry_index = restored.entry_index
        row.position_seconds = restored.position_seconds
        row.unavailable_policy = restored.unavailable_policy
        row.updated_at = restored.updated_at
        state.occurrence_ids = json.dumps(prior["ids"])
        state.inverse = None
        state.change_kind = "edited" if prior.get("edited") is True else None
        return replace(restored, occurrence_ids=prior["ids"], queue_generation=restored.revision,
                       queue_edited=history.queue_edited(state))
