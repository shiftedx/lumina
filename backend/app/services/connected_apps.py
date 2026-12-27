"""Connected apps (ADR 0010): per-device, scoped, revocable bearer credentials for non-browser clients.

Token lifecycle validation lives in app.security; this module mints, lists, revokes and resolves stream callers.
"""
from __future__ import annotations

import hashlib
import hmac
import logging
import re
import secrets
import threading
import time
import uuid
import weakref
from collections import OrderedDict
from dataclasses import dataclass
from datetime import timedelta
from typing import TYPE_CHECKING
from urllib.parse import unquote

from fastapi import Depends, HTTPException, Request
from sqlalchemy import and_, false, or_
from sqlalchemy.orm import Session

from app.db import get_db
from app.media_schemas import ConnectedApp, ConnectedAppScope
from app.models import AppSettings, DeviceToken, MediaCastTicket, MemberAccess, User
from app.persistence import write_transaction
from app.security import DEVICE_TOKEN_IDLE_DAYS, MAX_BEARER_LENGTH, resolve_device_token, session_digest, utcnow, validate_device_token_record
from app.services.rate_limit import grant_address
from app.services.local_playback_sessions import sessions
from app.services import member_access, music_cast_capabilities, two_factor
from app.services.background_work import background_work
from app.services.media_titles import parse_item_id
from app.services.yt_dlp_service import YtDlpService

if TYPE_CHECKING:
    from app.services.jellyfin import CredentialStreamFile

audit_log = logging.getLogger("lumina.audit")
_MUSIC_STORAGE_ID_LABEL = b"lumina:music-storage-id:v1\0"
_MUSIC_STORAGE_KEY_LABEL = b"lumina:music-storage-id:v1:derive"
_music_storage_keys: weakref.WeakKeyDictionary = weakref.WeakKeyDictionary()
_music_storage_keys_lock = threading.Lock()


def to_connected_app(record: DeviceToken, owner_display_name: str | None = None) -> ConnectedApp:
    return ConnectedApp(
        id=record.id,
        user_id=record.user_id,
        owner_display_name=owner_display_name,
        kind=record.kind,
        scope=record.scope,
        device_name=record.device_name,
        client=record.client,
        client_version=record.client_version,
        created_at=record.created_at,
        last_seen_at=record.last_seen_at,
    )


def create_agent_token(db: Session, user: User, name: str, scope: ConnectedAppScope) -> tuple[DeviceToken, str]:
    """Mint an agent token; the raw value is returned once and only its digest is stored."""
    device_name = name.strip()
    if not device_name:
        raise ValueError("Name the connected app.")
    token = secrets.token_urlsafe(32)
    record = DeviceToken(
        id=str(uuid.uuid4()),
        user_id=user.id,
        kind="agent",
        scope=scope,
        token_digest=session_digest(token),
        # Prefixed so a Jellyfin client's DeviceId can never collide with an agent row.
        device_id=f"agent:{uuid.uuid4()}",
        device_name=device_name,
    )
    with write_transaction(db, name="agent_token_create"):
        db.add(record)
        db.flush()
    audit_log.info("connected_app.create user=%s app=%s kind=agent scope=%s", user.id, record.id, scope)
    return record, token


def new_app_password(user: User, name: str) -> tuple[DeviceToken, str]:
    """An app password (2.9.0): what a Jellyfin app or HTTP Basic client types instead of the account password, so a
    two-step account can still use apps that cannot ask for a code. Shown once; only its digest is stored."""
    label = name.strip()
    if not label:
        raise ValueError("Name the app, for example Infuse on the living-room Apple TV.")
    password = two_factor.random_code(5)
    record = DeviceToken(
        id=str(uuid.uuid4()),
        user_id=user.id,
        kind="app_password",
        scope="write",
        token_digest=session_digest(two_factor.normalize_code(password)),
        device_id=f"apppw:{uuid.uuid4()}",  # its own namespace: a client DeviceId can never collide with it
        device_name=label[:255],
    )
    return record, password


def create_app_password(db: Session, user: User, name: str) -> tuple[DeviceToken, str]:
    """Persist a password; callers that need an atomic larger operation use ``new_app_password``."""
    record, password = new_app_password(user, name)
    with write_transaction(db, name="app_password_create"):
        db.add(record)
        db.flush()
    audit_log.info("connected_app.create user=%s app=%s kind=app_password", user.id, record.id)
    return record, password


def sign_out_all_apps(db: Session, user: User) -> int:
    """Revoke every Jellyfin and agent sign-in of the member; app passwords stay, so apps can sign in again with one."""
    with write_transaction(db, name="connected_apps_sign_out_all"):
        ids = [row.id for row in db.query(DeviceToken.id).filter(DeviceToken.user_id == user.id, DeviceToken.kind.in_(("jellyfin", "agent")))]
        if ids:
            _revoke_device_cast_tickets(db, ids)
            db.query(DeviceToken).filter(DeviceToken.id.in_(ids)).delete(synchronize_session=False)
            db.flush()
    for app_id in ids:
        sessions.stop_where(user_id=user.id, device=app_id)
    audit_log.info("connected_app.sign_out_all user=%s count=%s", user.id, len(ids))
    return len(ids)


def list_connected_apps(db: Session, user: User) -> list[ConnectedApp]:
    """The caller's apps; an admin sees every member's, with an owner name."""
    # Idle rows are hidden here and deleted on their next use, not swept; add a sweep if the table grows.
    cutoff = utcnow() - timedelta(days=DEVICE_TOKEN_IDLE_DAYS)
    query = (
        db.query(DeviceToken, User.display_name)
        .join(User, User.id == DeviceToken.user_id)
        # App passwords are used only when an app signs in, so they never idle out.
        .filter(or_(DeviceToken.last_seen_at > cutoff, DeviceToken.kind == "app_password"))
    )
    is_admin = two_factor.owner_capable(db, user)
    if not is_admin:
        query = query.filter(DeviceToken.user_id == user.id)
    rows = query.order_by(DeviceToken.last_seen_at.desc(), DeviceToken.id).all()
    return [to_connected_app(record, owner if is_admin else None) for record, owner in rows]


def revoke_connected_app(db: Session, actor: User, app_id: str) -> None:
    """Delete one app; members revoke their own, admins anyone's. Invisible means LookupError (404)."""
    with write_transaction(db, name="connected_app_revoke"):
        record = db.get(DeviceToken, app_id, populate_existing=True)
        if record is None or (record.user_id != actor.id and not two_factor.owner_capable(db, actor)):
            raise LookupError(app_id)
        user_id = record.user_id  # Read before the delete expires the row
        # Revoking an app password signs out the apps that signed in with it.
        signed_in = [row.id for row in db.query(DeviceToken.id).filter(DeviceToken.app_password_id == app_id)] if record.kind == "app_password" else []
        _revoke_device_cast_tickets(db, [app_id, *signed_in])
        db.delete(record)
        if signed_in:
            db.query(DeviceToken).filter(DeviceToken.id.in_(signed_in)).delete(synchronize_session=False)
        db.flush()
    for device in (app_id, *signed_in):
        sessions.stop_where(user_id=user_id, device=device)  # its HLS encodes end with it
    audit_log.info("connected_app.revoke actor=%s app=%s", actor.id, app_id)


def _revoke_device_cast_tickets(db: Session, device_ids: list[str]) -> None:
    """End receiver-owned conversions before their issuing paired device disappears."""
    if not device_ids:
        return
    music_cast_capabilities.revoke_for_devices(db, device_ids)
    tickets = db.query(MediaCastTicket).filter(MediaCastTicket.issuer_device_id.in_(device_ids)).all()
    for ticket in tickets:
        if ticket.playback_session_id:
            sessions.stop(ticket.playback_session_id, ticket.user_id)
        db.delete(ticket)


# ---- Jellyfin clients ------------------------------------------------

_AUTH_SCHEMES = frozenset({"mediabrowser", "emby"})
# key="quoted value" or key=bare; values may be URL-encoded (Device="Dana%27s%20iPhone").
_AUTH_PARAM = re.compile(r'(\w+)\s*=\s*(?:"([^"]*)"|([^,\s]*))')
_SERVER_ID_LABEL = b"lumina-jellyfin-server-id"


@dataclass(frozen=True)
class ClientAuth:
    """What a Jellyfin client said about itself; every field is untrusted input."""

    token: str | None = None
    client: str | None = None
    device: str | None = None
    device_id: str | None = None
    version: str | None = None


@dataclass(frozen=True)
class StreamCaller:
    """The authenticated stream user and, for the one-query path, its selected-file row."""

    user: User
    resolution: CredentialStreamFile | None = None


def _auth_params(value: str | None) -> dict[str, str]:
    scheme, _, rest = (value or "").strip().partition(" ")
    if scheme.lower() not in _AUTH_SCHEMES:
        return {}
    return {
        match.group(1).lower(): unquote(match.group(2) if match.group(2) is not None else match.group(3)).strip()
        for match in _AUTH_PARAM.finditer(rest)
    }


def parse_client_auth(request: Request) -> ClientAuth:
    """Token sources in order: Authorization, X-Emby-Authorization (MediaBrowser/Emby scheme),
    X-Emby-Token, X-MediaBrowser-Token, query api_key/apikey (any case). Cookies are never read."""
    params = {**_auth_params(request.headers.get("x-emby-authorization")), **_auth_params(request.headers.get("authorization"))}
    query = {key.lower(): value for key, value in request.query_params.multi_items()}
    token = (
        params.get("token")
        or request.headers.get("x-emby-token")
        or request.headers.get("x-mediabrowser-token")
        or query.get("api_key")
        or query.get("apikey")
    )
    return ClientAuth(
        token=(token or "").strip() or None,
        client=params.get("client") or None,
        device=params.get("device") or None,
        device_id=params.get("deviceid") or None,
        version=params.get("version") or None,
    )


def _clip(value: str | None, limit: int) -> str | None:
    return value[:limit] if value else None


def mint_device_token(
    db: Session, user: User, auth: ClientAuth, *, last_ip: str | None = None, app_password_id: str | None = None,
) -> tuple[DeviceToken, str]:
    """Sign a Jellyfin client in: one write-scoped token per (member, DeviceId); signing in again replaces it."""
    # agent: and apppw: are DeviceId namespaces of other rows; a sign-in must never overwrite one.
    if not auth.device_id or len(auth.device_id) > 255 or auth.device_id.lower().startswith(("agent:", "apppw:")):
        raise ValueError("The client did not send a usable DeviceId.")
    token = secrets.token_urlsafe(32)
    with write_transaction(db, name="device_token_mint"):
        record = (
            db.query(DeviceToken)
            .filter(DeviceToken.user_id == user.id, DeviceToken.device_id == auth.device_id)
            .populate_existing()
            .first()
        )
        if record is None:
            record = DeviceToken(id=str(uuid.uuid4()), user_id=user.id, device_id=auth.device_id)
            db.add(record)
        record.kind, record.scope = "jellyfin", "write"  # players report progress
        record.token_digest = session_digest(token)
        record.device_name = _clip(auth.device or auth.client, 255) or "Jellyfin app"
        record.client, record.client_version = _clip(auth.client, 120), _clip(auth.version, 64)
        record.last_seen_at, record.last_ip = utcnow(), last_ip
        record.app_password_id = app_password_id
        db.flush()
    audit_log.info("connected_app.sign_in user=%s app=%s kind=jellyfin", user.id, record.id)
    return record, token


def jellyfin_server_key(db: Session) -> bytes:
    """The 32-byte secret behind ServerId and image-tag HMACs; created on first use, never rotated."""
    stored = YtDlpService(db).get_app_settings().jellyfin_server_key
    if not stored:
        with write_transaction(db, name="jellyfin_server_key_create"):
            record = db.get(AppSettings, 1, populate_existing=True) or YtDlpService(db).ensure_app_settings()
            if not record.jellyfin_server_key:
                record.jellyfin_server_key = secrets.token_hex(32)
                db.flush()
            stored = record.jellyfin_server_key
    return bytes.fromhex(stored)


def jellyfin_server_id(db: Session) -> str:
    return hmac.new(jellyfin_server_key(db), _SERVER_ID_LABEL, hashlib.sha256).hexdigest()[:32]


def music_storage_id(db: Session, user: User) -> str:
    """An opaque, browser-only namespace for one install and member incarnation."""
    bind = db.get_bind()
    with _music_storage_keys_lock:
        key = _music_storage_keys.get(bind)
    if key is None:
        derived = hmac.new(jellyfin_server_key(db), _MUSIC_STORAGE_KEY_LABEL, hashlib.sha256).digest()
        with _music_storage_keys_lock:
            key = _music_storage_keys.setdefault(bind, derived)
    created = user.created_at.isoformat(timespec="microseconds")
    message = _MUSIC_STORAGE_ID_LABEL + user.id.encode() + b"\0" + created.encode()
    return hmac.new(key, message, hashlib.sha256).hexdigest()[:32]


def require_jellyfin_enabled(db: Session = Depends(get_db, scope="function")) -> AppSettings:
    """404 while disabled; retain the settings row in FastAPI's request dependency cache."""
    # SQLAlchemy's identity map uses weak references. Keeping this request's row
    # alive lets ServerId and other helpers reuse it without reloading every column.
    record = db.get(AppSettings, 1)
    if record is None or not record.jellyfin_enabled:
        raise HTTPException(status_code=404, detail="Not Found")
    return record


STREAM_GRANT_SECONDS = 4 * 3600
IMAGE_GRANT_SECONDS = 600
STREAM_GRANT_LIMIT = 512


class _StreamGrants:
    """(client address, item id) -> the token that asked PlaybackInfo for it.

    Jellyfin's /Videos/{id}/stream needs no auth, and Jellyfin for Android TV 0.19's player sends none.
    A grant lets that one address stream that one item as the PlaybackInfo caller, so the normal
    token checks (revocation, idle expiry, member access, screen time) still run on every request.
    In-memory: after a restart the stream 401s until the client asks PlaybackInfo again.
    """

    def __init__(self, seconds: float = STREAM_GRANT_SECONDS, *, sliding: bool = True) -> None:
        self._seconds, self._sliding = seconds, sliding
        self._items: OrderedDict[tuple[str, str], tuple[str, float]] = OrderedDict()
        self._lock = threading.Lock()

    def put(self, address: str | None, item_ids: list[str | None], token: str) -> None:
        if not address:
            return
        expires = time.monotonic() + self._seconds
        with self._lock:
            for item_id in filter(None, item_ids):
                self._items[(address, item_id)] = (token, expires)
                self._items.move_to_end((address, item_id))
            while len(self._items) > STREAM_GRANT_LIMIT:
                self._items.popitem(last=False)

    def clear(self) -> None:
        with self._lock:
            self._items.clear()

    def get(self, address: str | None, item_id: str | None) -> str | None:
        with self._lock:
            found = self._items.get((address, item_id)) if address and item_id else None
            if found is None or found[1] < time.monotonic():
                return None
            if self._sliding:  # a paused film keeps it
                self._items[(address, item_id)] = (found[0], time.monotonic() + self._seconds)
            return found[0]


stream_grants = _StreamGrants()
# Poster nodes (Jellyfin for Roku) cannot send a header, and some art requests carry no signed tag. Any authenticated
# Jellyfin request from an address refreshes this grant (the token it presented); /Items/{id}/Images/... may then use it
# for ids that are random, never for a request that names a tag. Not sliding: an address that stops calling the API loses it.
image_grants = _StreamGrants(IMAGE_GRANT_SECONDS, sliding=False)
IMAGE_GRANT_KEY = "images"


def _jellyfin_snapshot(
    db: Session,
    request: Request,
    record: DeviceToken,
    user: User,
    presented: str | None,
    *,
    loaded_access: MemberAccess | None = None,
    access_was_loaded: bool = False,
) -> User:
    """Apply the shared Jellyfin claims, grants, and detached access snapshot."""
    claimed = [value for key, value in request.query_params.multi_items() if key.lower() == "userid"]
    if "uid" in request.path_params:
        claimed.append(request.path_params["uid"])
    # Every claim must be the caller: a route may read any one of repeated userId values.
    if any(parse_item_id(value) != parse_item_id(user.id) for value in claimed):
        raise HTTPException(status_code=404, detail="Not Found")
    request.state.connected_app_id = record.id
    request.state.resource_user_id = user.id
    if presented:
        image_grants.put(grant_address(request), [IMAGE_GRANT_KEY], presented)
    snapshot = User(id=user.id, username=user.username, display_name=user.display_name, role=user.role, is_active=user.is_active)
    if access_was_loaded:
        return member_access.carry_loaded_access(db, snapshot, user, loaded_access)
    return member_access.carry_access(db, snapshot, user)  # ADR 0019: the Jellyfin API's queries take the literal clause


def jellyfin_stream_user(request: Request, item_id: str, db: Session, media_source_id: str | None = None) -> StreamCaller:
    """Resolve a stream caller in its endpoint worker.

    An explicit credential combines the API-enable gate, token, and member lookup
    into one live query.  Header-less players retain their PlaybackInfo grant path:
    its enable gate remains before the grant lookup and normal Jellyfin resolver.
    """
    presented = parse_client_auth(request).token
    if presented is None:
        enabled = require_jellyfin_enabled(db)
        request.state.stream_grant_token = stream_grants.get(grant_address(request), parse_item_id(item_id))
        return StreamCaller(jellyfin_user(request, db, enabled))

    wanted, entity_id = parse_item_id(media_source_id), parse_item_id(item_id)
    if len(presented) <= MAX_BEARER_LENGTH and wanted is not None and entity_id is not None and wanted != entity_id:
        # Imported lazily because app.services.jellyfin also exposes the server-id helpers above.
        from app.services import jellyfin as jf

        result = jf.selected_stream_with_credential(
            db, item_id, media_source_id, token_digest=session_digest(presented),
            cutoff=utcnow() - timedelta(days=DEVICE_TOKEN_IDLE_DAYS),
        )
        if result is None or not result.enabled:
            raise HTTPException(status_code=404, detail="Not Found")
        resolved = validate_device_token_record(db, request, (result.token, result.user) if result.token is not None else None)
        if resolved is None:
            raise HTTPException(status_code=401, detail="Authentication required")
        record, user = resolved
        snapshot = _jellyfin_snapshot(db, request, record, user, presented, loaded_access=result.access, access_was_loaded=True)
        background_work.begin_request(request.scope)
        return StreamCaller(
            snapshot,
            resolution=result,
        )

    token_match = (
        and_(DeviceToken.token_digest == session_digest(presented), DeviceToken.kind == "jellyfin")
        if len(presented) <= MAX_BEARER_LENGTH
        else false()
    )
    found = (
        db.query(AppSettings.jellyfin_enabled, DeviceToken, User)
        .select_from(AppSettings)
        .outerjoin(DeviceToken, token_match)
        .outerjoin(User, User.id == DeviceToken.user_id)
        .filter(AppSettings.id == 1)
        .one_or_none()
    )
    if found is None or not found[0]:
        raise HTTPException(status_code=404, detail="Not Found")
    resolved = validate_device_token_record(db, request, (found[1], found[2]) if found[1] is not None else None)
    if resolved is None:
        raise HTTPException(status_code=401, detail="Authentication required")
    record, user = resolved
    snapshot = _jellyfin_snapshot(db, request, record, user, presented)
    background_work.begin_request(request.scope)
    return StreamCaller(snapshot)


def jellyfin_user(
    request: Request,
    db: Session = Depends(get_db, scope="function"),
    _enabled: AppSettings | None = Depends(require_jellyfin_enabled),
) -> User:
    """Authenticate a /jellyfin request by its jellyfin device token.

    Returns a transient User snapshot, so no DB session is held while a route streams a file.
    A legacy ``{uid}`` path segment or ``userId`` query value must be the caller, else 404.
    """
    presented = parse_client_auth(request).token
    token = presented or getattr(request.state, "stream_grant_token", None)
    resolved = resolve_device_token(db, request, token, kind="jellyfin")
    if resolved is None:
        raise HTTPException(status_code=401, detail="Authentication required")
    record, user = resolved
    snapshot = _jellyfin_snapshot(db, request, record, user, presented)
    background_work.begin_request(request.scope)
    return snapshot
