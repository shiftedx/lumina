"""Native music listening rooms stay ephemeral and visibility-scoped."""
from __future__ import annotations

import uuid
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import db as db_module
from app.main import app
from app.models import LibraryItem, MediaTitle, MusicAcquisition, StorageRoot
from app.services import music_listening_rooms as room_service
from title_support import ALICE, ALICE_TOKEN, BOB, BOB_TOKEN, ROOT, add_file, jellyfin_household, mediabrowser, uid

BASE = "/Lumina/Music/rooms"
ARTIST, ALBUM = uid(950), uid(951)
SHARED, ALICE_PRIVATE, BOB_PRIVATE = uid(952), uid(953), uid(954)


@pytest.fixture
def native_rooms(tmp_path: Path):  # noqa: ANN201
    jellyfin_household(tmp_path / "media")
    with db_module.SessionLocal.begin() as db:
        root = Path(db.get(StorageRoot, ROOT).path)
        db.add_all([
            MediaTitle(id=ARTIST, type="artist", key="rooms:artist", root_id=ROOT, name="Room Artist"),
            MediaTitle(id=ALBUM, type="album", key="rooms:album", root_id=ROOT, parent_id=ARTIST, name="Room Album", year=2027),
        ])
        db.flush()
        add_file(db, root, "rooms/shared.flac", item_id=SHARED, title_id=ALBUM, owner=ALICE,
                 title="Shared Song", kind="track", visibility="shared", duration=180,
                 metadata={"artist": "Room Artist", "album": "Room Album", "track_number": 1})
        add_file(db, root, "rooms/alice.flac", item_id=ALICE_PRIVATE, title_id=ALBUM, owner=ALICE,
                 title="Alice Private Song", kind="track", visibility="private", duration=180,
                 metadata={"artist": "Room Artist", "album": "Room Album", "track_number": 2})
        add_file(db, root, "rooms/bob.flac", item_id=BOB_PRIVATE, title_id=ALBUM, owner=BOB,
                 title="Bob Private Song", kind="track", visibility="private", duration=180,
                 metadata={"artist": "Room Artist", "album": "Room Album", "track_number": 3})
        db.add(MusicAcquisition(
            id=str(uuid.uuid4()), user_id=BOB, connector_id="lidarr", foreign_artist_id=str(uuid.uuid4()),
            foreign_album_id=str(uuid.uuid4()), artist_name="Bob Request Artist", album_name="Bob Private Request",
            status="pending_approval", args={}, result={},
        ))
    room_service.clear_rooms()
    client = TestClient(app, base_url="http://localhost")
    yield client
    client.close()
    room_service.clear_rooms()


def call(client: TestClient, method: str, path: str, *, token: str = ALICE_TOKEN, **kwargs):  # noqa: ANN201
    return client.request(method, BASE + path, headers=mediabrowser(token) if token else {}, **kwargs)


def test_room_create_join_publish_suggest_and_end_are_member_scoped(native_rooms: TestClient) -> None:
    created = call(native_rooms, "POST", "", json={"track_id": SHARED, "position_seconds": 4, "is_playing": True})
    assert created.status_code == 201
    result = created.json()
    assert result["role"] == "host" and len(result["code"]) == 6
    room_id, code = result["room_id"], result["code"]
    assert result["snapshot"]["track"]["id"] == SHARED
    assert result["snapshot"]["position_seconds"] == 4

    assert call(native_rooms, "GET", f"/{room_id}", token="").status_code == 401
    assert call(native_rooms, "GET", f"/{room_id}", token=BOB_TOKEN).status_code == 404
    joined = call(native_rooms, "POST", "/join", token=BOB_TOKEN, json={"code": code.lower()})
    assert joined.status_code == 200
    assert joined.json()["role"] == "follower"
    assert joined.json()["snapshot"]["track"]["id"] == SHARED

    assert call(native_rooms, "PUT", f"/{room_id}/state", token=BOB_TOKEN,
                json={"track_id": SHARED, "position_seconds": 12, "is_playing": False}).status_code == 403
    suggestion = call(native_rooms, "POST", f"/{room_id}/suggestions", token=BOB_TOKEN, json={"track_id": SHARED})
    assert suggestion.status_code == 200
    assert suggestion.json()["snapshot"]["suggestions"][0]["track"]["id"] == SHARED
    assert call(native_rooms, "GET", f"/{room_id}").json()["suggestions"][0]["track"]["id"] == SHARED

    assert call(native_rooms, "POST", f"/{room_id}/end").status_code == 204
    assert call(native_rooms, "GET", f"/{room_id}").status_code == 404
    assert call(native_rooms, "POST", "/join", token=BOB_TOKEN, json={"code": code}).status_code == 404


def test_snapshot_redacts_host_private_track_and_rechecks_changed_access(native_rooms: TestClient) -> None:
    created = call(native_rooms, "POST", "", json={"track_id": ALICE_PRIVATE, "position_seconds": 21, "is_playing": True}).json()
    room_id, code = created["room_id"], created["code"]
    joined = call(native_rooms, "POST", "/join", token=BOB_TOKEN, json={"code": code})
    assert joined.status_code == 200
    redacted = joined.json()["snapshot"]
    assert redacted["track"] is None
    assert redacted["position_seconds"] == 0 and redacted["is_playing"] is False
    assert "Alice Private Song" not in joined.text and ALICE_PRIVATE not in joined.text

    call(native_rooms, "PUT", f"/{room_id}/state", json={"track_id": SHARED, "position_seconds": 8, "is_playing": True})
    assert call(native_rooms, "GET", f"/{room_id}", token=BOB_TOKEN).json()["track"]["id"] == SHARED
    with db_module.SessionLocal.begin() as db:
        item = db.get(LibraryItem, SHARED)
        item.visibility, item.user_id = "private", ALICE
    after_change = call(native_rooms, "GET", f"/{room_id}", token=BOB_TOKEN)
    assert after_change.status_code == 200
    assert after_change.json()["track"] is None
    assert "Shared Song" not in after_change.text and SHARED not in after_change.text


def test_suggestions_accept_visible_tracks_only_and_never_disclose_requests(native_rooms: TestClient) -> None:
    created = call(native_rooms, "POST", "", json={"track_id": SHARED}).json()
    room_id, code = created["room_id"], created["code"]
    assert call(native_rooms, "POST", "/join", token=BOB_TOKEN, json={"code": code}).status_code == 200
    private = call(native_rooms, "POST", f"/{room_id}/suggestions", token=BOB_TOKEN, json={"track_id": BOB_PRIVATE})
    assert private.status_code == 404
    with db_module.SessionLocal() as db:
        request_id = db.query(MusicAcquisition.id).filter(MusicAcquisition.user_id == BOB).scalar()
    request = call(native_rooms, "POST", f"/{room_id}/suggestions", token=BOB_TOKEN, json={"track_id": request_id})
    assert request.status_code == 404
    assert "Bob Private Request" not in request.text and request_id not in request.text
    malformed = call(native_rooms, "POST", f"/{room_id}/suggestions", token=BOB_TOKEN,
                     json={"request_id": request_id})
    assert malformed.status_code == 400


def test_heartbeat_refreshes_ttl_but_polling_does_not(native_rooms: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    clock = {"value": 100.0}
    monkeypatch.setattr(room_service, "monotonic", lambda: clock["value"])
    created = call(native_rooms, "POST", "", json={}).json()
    room_id, code = created["room_id"], created["code"]
    clock["value"] += room_service.ROOM_TTL_SECONDS - 1
    assert call(native_rooms, "GET", f"/{room_id}").status_code == 200
    heartbeat = call(native_rooms, "POST", f"/{room_id}/heartbeat", json={})
    assert heartbeat.status_code == 200
    clock["value"] += room_service.ROOM_TTL_SECONDS - 1
    assert call(native_rooms, "POST", "/join", token=BOB_TOKEN, json={"code": code}).status_code == 200
    clock["value"] += 2
    assert call(native_rooms, "GET", f"/{room_id}").status_code == 404


def test_room_registry_evicts_oldest_room_at_bound(native_rooms: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(room_service, "MAX_ROOMS", 1)
    first = call(native_rooms, "POST", "", json={}).json()
    second = call(native_rooms, "POST", "", json={}).json()
    assert call(native_rooms, "GET", f"/{first['room_id']}").status_code == 404
    assert call(native_rooms, "GET", f"/{second['room_id']}").status_code == 200
