"""Member listening sessions retain intent without leaking revoked music."""
from __future__ import annotations

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from app.db import get_db
from app.models import (LibraryItem, LibraryItemArtifact, MediaArtifact, MediaTitle, MusicAcquisition, MusicListeningSession,
                        StorageRoot, User)
from app.routers import music_listening_session
from app.security import get_current_user
from support import make_user


URL = "/api/me/music-session"
TRACK_ONE, TRACK_TWO = "track-one", "track-two"


@pytest.fixture
def listening_api(db_factory):  # noqa: ANN001, ANN201
    app = FastAPI()
    music_listening_session.register(app)
    current = {"id": "alice"}
    with db_factory.begin() as db:
        db.add_all([
            make_user("alice"), make_user("bob"),
            MediaTitle(id="album", type="album", key="album:one", name="Album"),
            LibraryItem(id=TRACK_ONE, user_id="alice", visibility="shared", title="First", kind="track", status="available", title_id="album", duration=120, metadata_json={"artist": "Artist"}),
            LibraryItem(id=TRACK_TWO, user_id="alice", visibility="shared", title="Second", kind="track", status="available", title_id="album", duration=90, metadata_json={"artist": "Artist"}),
        ])

    def override_db():  # noqa: ANN202
        with db_factory() as db:
            try:
                yield db
                db.commit()
            except Exception:
                db.rollback()
                raise

    def current_user() -> User:
        with db_factory() as db:
            return db.get(User, current["id"])

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = current_user
    with TestClient(app, base_url="http://localhost") as client:
        yield client, db_factory, current


def body(revision: int, ids: list[str], *, index: int | None = 0, position: float = 0, repeat: str = "off", shuffle: bool = False) -> dict:
    return {
        "base_revision": revision, "item_ids": ids, "current_index": index, "position_seconds": position,
        "repeat": repeat, "shuffle": shuffle, "active_output": {"kind": "browser"},
    }


def test_session_round_trip_keeps_duplicates_and_intentional_rewind(listening_api) -> None:  # noqa: ANN001
    client, _factory, _current = listening_api
    assert client.get(URL).json() == {
        "revision": 0, "queue": [], "current_index": None, "position_seconds": 0,
        "repeat": "off", "shuffle": False, "active_output": {"kind": "browser"}, "updated_at": None, "removed_count": 0,
        "entries": [], "entry_index": None, "unavailable_policy": "skip",
    }

    saved = client.put(URL, json=body(0, [TRACK_ONE, TRACK_TWO, TRACK_ONE], index=2, position=50, repeat="all", shuffle=True))
    assert saved.status_code == 200
    first = saved.json()
    assert first["revision"] == 1
    assert first["queue_edited"] is False
    assert [track["id"] for track in first["queue"]] == [TRACK_ONE, TRACK_TWO, TRACK_ONE]
    assert (first["current_index"], first["position_seconds"], first["repeat"], first["shuffle"]) == (2, 50, "all", True)

    rewound = client.put(URL, json=body(1, [TRACK_ONE, TRACK_TWO, TRACK_ONE], index=2, position=7, repeat="all", shuffle=True))
    assert rewound.status_code == 200
    assert (rewound.json()["revision"], rewound.json()["position_seconds"]) == (2, 7)


def test_queue_edited_tracks_manual_structure_through_checkpoints_and_undo(listening_api) -> None:  # noqa: ANN001
    client, _factory, _current = listening_api
    initial = client.put(URL, json=body(0, [TRACK_ONE, TRACK_TWO])).json()
    assert initial["queue_edited"] is False

    moved = client.put(URL, json=body(1, [TRACK_TWO, TRACK_ONE], index=1)).json()
    assert moved["queue_edited"] is True
    checkpoint = client.put(URL, json=body(2, [TRACK_TWO, TRACK_ONE], index=1, position=7)).json()
    assert checkpoint["queue_edited"] is True

    undone = client.post(URL + "/undo", json={"base_revision": 3, "queue_generation": moved["queue_generation"]}).json()
    assert undone["queue_edited"] is False

    added = client.put(URL, json={
        **body(4, [TRACK_ONE, TRACK_TWO, TRACK_ONE]),
        "occurrence_ids": [*undone["occurrence_ids"], None],
    }).json()
    assert added["queue_edited"] is True
    removed = client.put(URL, json={
        **body(5, [TRACK_ONE]),
        "occurrence_ids": [added["occurrence_ids"][0]],
    }).json()
    assert removed["queue_edited"] is True

    policy = client.put(URL, json={
        **body(6, [TRACK_ONE]), "unavailable_policy": "wait",
        "entries": [{"kind": "track", "item_id": TRACK_ONE}], "entry_index": 0,
    }).json()
    assert policy["queue_edited"] and policy["undo_summary"] == "Changed waiting policy"
    restored = client.post(URL + "/undo", json={"base_revision": 7, "queue_generation": policy["queue_generation"]}).json()
    assert restored["queue_edited"] and restored["undo_summary"] is None
    assert client.get(URL).json()["queue_edited"] is True

    replaced = client.put(URL, json=body(8, [TRACK_TWO])).json()
    assert replaced["queue_edited"] is False
    assert client.get(URL).json()["queue_edited"] is False


def test_generated_provenance_preserves_manual_occurrences_and_downgrades_on_legacy_rewrite(listening_api) -> None:  # noqa: ANN001
    client, factory, _current = listening_api
    payload = body(0, [TRACK_ONE, TRACK_TWO, TRACK_ONE], index=1, position=17)
    payload.update({"entries": [
        {"kind": "track", "item_id": TRACK_ONE},
        {"kind": "track", "item_id": TRACK_ONE, "provenance": {"source": "contextual_mix", "reason": "same_artist"}},
        {"kind": "track", "item_id": TRACK_TWO, "provenance": {"source": "contextual_mix", "reason": "shared_genre"}},
        {"kind": "track", "item_id": TRACK_ONE},
    ], "entry_index": 2})
    saved = client.put(URL, json=payload)
    assert saved.status_code == 200
    result = saved.json()
    assert [track["id"] for track in result["queue"]] == [TRACK_ONE, TRACK_TWO, TRACK_ONE]
    assert result["entry_index"] == 1 and result["current_index"] == 1 and result["position_seconds"] == 17
    assert [entry.get("provenance") for entry in result["entries"]] == [None, {"source": "contextual_mix", "reason": "shared_genre"}, None]

    conflict = client.put(URL, json=body(0, [TRACK_ONE]))
    assert conflict.status_code == 409
    assert conflict.json()["detail"]["session"]["entries"][1]["provenance"] == {"source": "contextual_mix", "reason": "shared_genre"}

    with factory.begin() as db:
        row = db.get(LibraryItem, TRACK_TWO)
        row.visibility, row.user_id = "private", "bob"
    pruned = client.get(URL).json()
    assert [track["id"] for track in pruned["queue"]] == [TRACK_ONE, TRACK_ONE]
    assert [entry.get("provenance") for entry in pruned["entries"]] == [None, None]
    assert "Second" not in str(pruned)

    # Older clients send only the flat queue. That deliberately strips optional
    # provenance while preserving its surviving ordered occurrences and rewind.
    legacy = client.put(URL, json=body(pruned["revision"], [TRACK_ONE, TRACK_ONE], index=1, position=7))
    assert legacy.status_code == 200
    assert (legacy.json()["current_index"], legacy.json()["position_seconds"]) == (1, 7)
    assert [entry.get("provenance") for entry in legacy.json()["entries"]] == [None, None]


def test_generated_provenance_is_bounded_to_contextual_reason_codes(listening_api) -> None:  # noqa: ANN001
    client, _factory, _current = listening_api
    payload = body(0, [TRACK_ONE])
    payload.update({"entries": [{"kind": "track", "item_id": TRACK_ONE,
                                  "provenance": {"source": "contextual_mix", "reason": "same_artist", "seed": "private"}}]})
    assert client.put(URL, json=payload).status_code == 422


def test_two_clients_conflict_exposes_only_current_safe_snapshot_and_owner_isolation(listening_api) -> None:  # noqa: ANN001
    client, _factory, current = listening_api
    assert client.put(URL, json=body(0, [TRACK_ONE], position=12)).status_code == 200
    conflict = client.put(URL, json=body(0, [TRACK_TWO], position=5))
    assert conflict.status_code == 409
    detail = conflict.json()["detail"]
    assert detail["code"] == "music_session_conflict"
    assert detail["session"]["revision"] == 1
    assert [track["id"] for track in detail["session"]["queue"]] == [TRACK_ONE]

    current["id"] = "bob"
    assert client.get(URL).json()["queue"] == []
    assert client.put(URL, json=body(0, [TRACK_TWO], position=3)).status_code == 200
    current["id"] = "alice"
    assert [track["id"] for track in client.get(URL).json()["queue"]] == [TRACK_ONE]


def test_read_prunes_lost_visibility_remaps_cursor_and_never_returns_old_metadata(listening_api) -> None:  # noqa: ANN001
    client, factory, _current = listening_api
    assert client.put(URL, json=body(0, [TRACK_ONE, TRACK_TWO, TRACK_ONE], index=2, position=20)).status_code == 200
    with factory.begin() as db:
        row = db.get(LibraryItem, TRACK_TWO)
        row.visibility, row.user_id = "private", "bob"

    pruned = client.get(URL)
    assert pruned.status_code == 200
    result = pruned.json()
    assert (result["revision"], result["removed_count"], result["current_index"], result["position_seconds"]) == (2, 1, 1, 20)
    assert [track["id"] for track in result["queue"]] == [TRACK_ONE, TRACK_ONE]
    assert "Second" not in pruned.text

    with factory.begin() as db:
        row = db.get(LibraryItem, TRACK_ONE)
        row.visibility, row.user_id = "private", "bob"
    gone = client.get(URL).json()
    assert (gone["queue"], gone["current_index"], gone["position_seconds"], gone["removed_count"]) == ([], None, 0, 2)


def test_put_prunes_mixed_hidden_ids_and_null_cursor_normalizes_without_a_second_revision(listening_api) -> None:  # noqa: ANN001
    client, factory, _current = listening_api
    with factory.begin() as db:
        row = db.get(LibraryItem, TRACK_TWO)
        row.visibility, row.user_id = "private", "bob"

    saved = client.put(URL, json=body(0, [TRACK_ONE, TRACK_TWO, TRACK_ONE], index=2, position=20))
    assert saved.status_code == 200
    result = saved.json()
    assert (result["revision"], result["removed_count"], result["current_index"], result["position_seconds"]) == (1, 1, 1, 20)
    assert [track["id"] for track in result["queue"]] == [TRACK_ONE, TRACK_ONE]
    assert "Second" not in saved.text

    reset = client.put(URL, json=body(1, [TRACK_ONE], index=None, position=45))
    assert reset.status_code == 200
    assert (reset.json()["revision"], reset.json()["current_index"], reset.json()["position_seconds"]) == (2, 0, 0)
    reloaded = client.get(URL).json()
    assert (reloaded["revision"], reloaded["removed_count"], reloaded["current_index"], reloaded["position_seconds"]) == (2, 0, 0, 0)


def test_legacy_checkpoint_cannot_echo_an_orphaned_output(listening_api) -> None:  # noqa: ANN001
    client, factory, _ = listening_api
    assert client.put(URL, json=body(0, [TRACK_ONE])).status_code == 200
    with factory.begin() as db:
        db.get(MusicListeningSession, "alice").active_output = {
            "kind": "sonos", "ticket_id": "missing", "speaker_id": "old", "extra": "discard",
        }
    saved = client.put(URL, json=body(1, [TRACK_ONE], position=3)).json()
    assert saved["active_output"] == {"kind": "browser"}
    assert saved["revision"] == 2
    assert client.get(URL).json() == saved


def test_session_rejects_unbounded_or_remote_output_payloads(listening_api) -> None:  # noqa: ANN001
    client, _factory, _current = listening_api
    malformed = body(0, [TRACK_ONE], index=3)
    assert client.put(URL, json=malformed).status_code == 422
    remote = body(0, [TRACK_ONE])
    remote["active_output"] = {"kind": "chromecast", "url": "http://speaker.invalid"}
    assert client.put(URL, json=remote).status_code == 422
    too_far = body(0, [TRACK_ONE], position=604_801)
    assert client.put(URL, json=too_far).status_code == 422
    invalid_id = body(0, ["track one"])
    assert client.put(URL, json=invalid_id).status_code == 422


def test_logical_acquisition_entries_keep_pending_intent_without_leaking_other_members(listening_api) -> None:  # noqa: ANN001
    import uuid
    from app.models import MusicAcquisition

    client, factory, _current = listening_api
    mine, other = str(uuid.uuid4()), str(uuid.uuid4())
    with factory.begin() as db:
        db.add_all([
            MusicAcquisition(id=mine, user_id="alice", connector_id="lidarr", foreign_artist_id=str(uuid.uuid4()),
                             foreign_album_id=str(uuid.uuid4()), artist_name="Artist", album_name="Pending album", status="requested"),
            MusicAcquisition(id=other, user_id="bob", connector_id="lidarr", foreign_artist_id=str(uuid.uuid4()),
                             foreign_album_id=str(uuid.uuid4()), artist_name="Other", album_name="Private album", status="requested"),
        ])
    payload = body(0, [TRACK_ONE], index=0)
    payload.update({"entries": [
        {"kind": "track", "item_id": TRACK_ONE},
        {"kind": "acquisition", "request_id": mine},
        {"kind": "acquisition", "request_id": other},
    ], "entry_index": 0, "unavailable_policy": "wait"})
    response = client.put(URL, json=payload)
    assert response.status_code == 200
    result = response.json()
    assert [track["id"] for track in result["queue"]] == [TRACK_ONE]
    assert [(entry["kind"], entry["state"]) for entry in result["entries"]] == [("track", "playable"), ("acquisition", "requested")]
    assert "Private album" not in response.text
    assert result["entry_index"] == 0 and result["unavailable_policy"] == "wait"
    a, pending = result["occurrence_ids"]
    payload.update(base_revision=1, entries=payload["entries"][1::-1], occurrence_ids=[pending, a])
    waiting = client.put(URL, json=payload).json()
    assert waiting["queue"] == []
    undo = {"base_revision": 2, "queue_generation": waiting["queue_generation"]}
    denied = client.post(URL + "/undo", json=undo)
    assert denied.status_code == 409
    assert denied.json()["detail"]["session"] == waiting
    payload.update(base_revision=2, entry_index=1)
    selected = client.put(URL, json=payload).json()
    restored = client.post(URL + "/undo", json={**undo, "base_revision": 3}).json()
    assert restored["occurrence_ids"] == [a, pending]
    assert restored["entry_index"] == 0 and restored["queue"] == selected["queue"]

    # Restoring Wait would now strand the selected track behind the request.
    payload.update(base_revision=4)
    client.put(URL, json=payload).raise_for_status()
    payload.update(base_revision=5, unavailable_policy="skip")
    skipped = client.put(URL, json=payload).json()
    undo = {"base_revision": 6, "queue_generation": skipped["queue_generation"]}
    assert client.post(URL + "/undo", json=undo).status_code == 409


def test_acquisition_album_keeps_selected_track_within_resolved_entry(listening_api) -> None:  # noqa: ANN001
    import uuid

    client, factory, _current = listening_api
    request_id, release_group = str(uuid.uuid4()), str(uuid.uuid4())
    with factory.begin() as db:
        db.get(MediaTitle, "album").metadata_json = {"release_group_id": release_group}
        db.get(LibraryItem, TRACK_ONE).metadata_json = {"artist": "Artist", "disc_number": 1, "track_number": 1}
        db.get(LibraryItem, TRACK_TWO).metadata_json = {"artist": "Artist", "disc_number": 1, "track_number": 2}
        db.add_all([
            StorageRoot(id="music-root", label="Music", path="/music", mode="external", enabled=True),
            MediaArtifact(id="one-artifact", root_id="music-root", relative_path="one.flac", ownership="managed", lifecycle="available"),
            MediaArtifact(id="two-artifact", root_id="music-root", relative_path="two.flac", ownership="managed", lifecycle="available"),
            LibraryItemArtifact(library_item_id=TRACK_ONE, artifact_id="one-artifact"),
            LibraryItemArtifact(library_item_id=TRACK_TWO, artifact_id="two-artifact"),
            MusicAcquisition(id=request_id, user_id="alice", connector_id="lidarr", foreign_artist_id=str(uuid.uuid4()),
                             foreign_album_id=release_group, artist_name="Artist", album_name="Album", status="awaiting_import", args={}, result={}),
        ])
    payload = body(0, [TRACK_ONE, TRACK_TWO], index=1, position=20)
    payload.update({"entries": [{"kind": "acquisition", "request_id": request_id}], "entry_index": 0})
    saved = client.put(URL, json=payload)
    assert saved.status_code == 200
    assert (saved.json()["current_index"], saved.json()["position_seconds"]) == (1, 20)
    assert [track["id"] for track in saved.json()["entries"][0]["tracks"]] == [TRACK_ONE, TRACK_TWO]
    restored = client.get(URL).json()
    assert (restored["current_index"], restored["position_seconds"]) == (1, 20)
    payload.update(base_revision=1, entries=[{"kind": "track", "item_id": TRACK_ONE}, *payload["entries"]],
                   occurrence_ids=[None, *restored["occurrence_ids"]], entry_index=1,
                   item_ids=[TRACK_ONE, TRACK_ONE, TRACK_TWO], current_index=2, position_seconds=6)
    edited = client.put(URL, json=payload).json()
    undone = client.post(URL + "/undo", json={"base_revision": 2, "queue_generation": edited["queue_generation"]}).json()
    assert (undone["entry_index"], undone["current_index"], undone["position_seconds"]) == (0, 1, 6)
    assert undone["queue"][1]["id"] == TRACK_TWO


def test_logical_order_retains_playable_tail_when_flat_queue_cap_is_reached(listening_api, monkeypatch) -> None:  # noqa: ANN001
    import uuid
    from app.services import music_queue_entries

    monkeypatch.setattr(music_queue_entries, "MAX_ENTRIES", 3)
    client, factory, _current = listening_api
    request_id, release_group = str(uuid.uuid4()), str(uuid.uuid4())
    with factory.begin() as db:
        db.get(MediaTitle, "album").metadata_json = {"release_group_id": release_group}
        db.get(LibraryItem, TRACK_ONE).metadata_json = {"artist": "Artist", "disc_number": 1, "track_number": 1}
        db.get(LibraryItem, TRACK_TWO).metadata_json = {"artist": "Artist", "disc_number": 1, "track_number": 2}
        db.add_all([
            StorageRoot(id="queue-root", label="Music", path="/queue", mode="external", enabled=True),
            MediaArtifact(id="queue-one", root_id="queue-root", relative_path="one.flac", ownership="managed", lifecycle="available"),
            MediaArtifact(id="queue-two", root_id="queue-root", relative_path="two.flac", ownership="managed", lifecycle="available"),
            LibraryItemArtifact(library_item_id=TRACK_ONE, artifact_id="queue-one"),
            LibraryItemArtifact(library_item_id=TRACK_TWO, artifact_id="queue-two"),
            MusicAcquisition(id=request_id, user_id="alice", connector_id="lidarr", foreign_artist_id=str(uuid.uuid4()),
                             foreign_album_id=release_group, artist_name="Artist", album_name="Album", status="awaiting_import", args={}, result={}),
        ])
    payload = body(0, [TRACK_ONE, TRACK_TWO, TRACK_ONE, TRACK_TWO], index=0)
    payload.update({"entries": [
        {"kind": "acquisition", "request_id": request_id},
        {"kind": "track", "item_id": TRACK_ONE},
        {"kind": "track", "item_id": TRACK_TWO},
    ], "entry_index": 0})
    saved = client.put(URL, json=payload)
    assert saved.status_code == 200
    result = saved.json()
    assert [track["id"] for track in result["queue"]] == [TRACK_ONE, TRACK_TWO, TRACK_ONE]
    assert [entry["state"] for entry in result["entries"]] == ["playable", "playable", "playable"]
    assert result["entries"][2]["tracks"] == []
    assert result["entries"][2]["message"] == "Available after the current queue"


@pytest.mark.parametrize("mapping", [None, [], [0], [0, True], [0, 3], [0, 0], [2, 0], [0, 1], [0, 2]])
def test_cast_restore_requires_exact_occurrences(listening_api, mapping) -> None:  # noqa: ANN001
    from datetime import timedelta
    from app.models import MusicCastTicket, utcnow

    client, factory, _ = listening_api
    ids = [TRACK_ONE, TRACK_TWO, TRACK_ONE]
    assert client.put(URL, json=body(0, ids)).status_code == 200
    descriptor = {"kind": "sonos", "ticket_id": "cast", "speaker_id": "room"}
    if mapping is not None:
        descriptor["queue_indices"] = mapping
    with factory.begin() as db:
        db.add(MusicCastTicket(id="cast", user_id="alice", speaker_id="room", token_hash="unused",
                               item_ids=[TRACK_ONE, TRACK_ONE], expires_at=utcnow() + timedelta(hours=1)))
        db.get(MusicListeningSession, "alice").active_output = descriptor
    restored = client.get(URL).json()
    if mapping == [0, 2]:
        assert restored["active_output"] == descriptor
        progress = client.put(URL, json=body(1, ids, index=2, position=7)).json()
        assert progress["active_output"] == descriptor
        restored = client.put(URL, json=body(2, [TRACK_ONE, TRACK_ONE, TRACK_TWO])).json()
    assert restored["active_output"] == {"kind": "browser"}
    assert client.get(URL).json()["revision"] == restored["revision"]
    with factory() as db:
        assert db.get(MusicCastTicket, "cast").expires_at <= utcnow()


def test_oversize_queue_rejected_without_truncating_session(listening_api) -> None:  # noqa: ANN001
    client, _, _ = listening_api
    saved = client.put(URL, json=body(0, [TRACK_ONE, TRACK_ONE], index=1)).json()
    assert client.put(URL, json=body(1, [TRACK_TWO] * 10_000)).status_code == 422
    assert client.get(URL).json() == saved


def test_duplicate_removal_revokes_even_when_mapped_id_still_matches(listening_api) -> None:  # noqa: ANN001
    from datetime import timedelta
    from app.models import MusicCastTicket, utcnow

    client, factory, _ = listening_api
    assert client.put(URL, json=body(0, [TRACK_ONE] * 3, index=1)).status_code == 200
    with factory.begin() as db:
        db.add(MusicCastTicket(id="cast", user_id="alice", speaker_id="room", token_hash="unused",
                               item_ids=[TRACK_ONE], expires_at=utcnow() + timedelta(hours=1)))
        db.get(MusicListeningSession, "alice").active_output = {
            "kind": "sonos", "ticket_id": "cast", "speaker_id": "room", "queue_indices": [1],
        }
    assert client.get(URL).json()["active_output"]["kind"] == "sonos"
    assert client.put(URL, json=body(1, [TRACK_ONE] * 2)).json()["active_output"] == {"kind": "browser"}
    with factory() as db:
        assert db.get(MusicCastTicket, "cast").expires_at <= utcnow()


def test_clear_requires_aligned_ids_and_undo_conflicts_without_selection(listening_api) -> None:  # noqa: ANN001
    client, _, _ = listening_api
    first = client.put(URL, json=body(0, [TRACK_ONE])).json()
    clear = body(1, [], index=None)
    assert client.put(URL, json={**clear, "occurrence_ids": first["occurrence_ids"]}).status_code == 422
    cleared = client.put(URL, json={**clear, "occurrence_ids": []}).json()
    assert cleared["undo_summary"] and cleared["queue"] == []
    undo = {"base_revision": cleared["revision"], "queue_generation": cleared["queue_generation"]}
    denied = client.post(URL + "/undo", json=undo)
    assert denied.status_code == 409
    assert denied.json()["detail"]["session"] == cleared


def test_undo_maps_duplicate_after_legacy_rewind_and_consumes_once(listening_api) -> None:  # noqa: ANN001
    client, _, member = listening_api
    first = client.put(URL, json=body(0, [TRACK_ONE, TRACK_TWO, TRACK_ONE], index=2)).json()
    a, b, c = first["occurrence_ids"]
    assert a != c
    moved = body(1, [TRACK_ONE, TRACK_ONE, TRACK_TWO], position=47)
    for invalid in ([a, a, b], [a, b, c]):
        assert client.put(URL, json={**moved, "occurrence_ids": invalid}).status_code == 422
    edit = client.put(URL, json={**moved, "occurrence_ids": [c, a, b]}).json()
    assert edit["undo_summary"] == "Reordered queue"
    assert client.put(URL, json=moved).status_code == 409
    seek = client.put(URL, json=body(2, moved["item_ids"], position=4, shuffle=True)).json()
    assert seek["queue_generation"] == edit["queue_generation"]
    undo = {"base_revision": 3, "queue_generation": edit["queue_generation"]}
    for stale in ({**undo, "base_revision": 2}, {**undo, "queue_generation": first["queue_generation"]}):
        assert client.post(URL + "/undo", json=stale).json()["detail"]["session"] == seek
    member["id"] = "bob"
    assert client.post(URL + "/undo", json=undo).json()["detail"]["session"]["queue"] == []
    member["id"] = "alice"
    restored = client.post(URL + "/undo", json=undo).json()
    assert restored["occurrence_ids"] == [a, b, c]
    assert restored["current_index"] == restored["entry_index"] == 2
    assert restored["position_seconds"] == 4 and restored["shuffle"]
    assert restored["undo_summary"] is None
    assert client.post(URL + "/undo", json={"base_revision": 4, "queue_generation": restored["queue_generation"]}).status_code == 409


def test_undo_rechecks_removed_track_and_forgets_inaccessible_inverse(listening_api) -> None:  # noqa: ANN001
    client, factory, _ = listening_api
    first = client.put(URL, json=body(0, [TRACK_ONE, TRACK_TWO])).json()
    edited = client.put(URL, json={**body(1, [TRACK_ONE]), "occurrence_ids": first["occurrence_ids"][:1]}).json()
    with factory.begin() as db:
        item = db.get(LibraryItem, TRACK_TWO)
        item.visibility, item.user_id = "private", "bob"
    denied = client.post(URL + "/undo", json={"base_revision": 2, "queue_generation": edited["queue_generation"]})
    assert denied.status_code == 409 and TRACK_TWO not in denied.text
    assert denied.json()["detail"]["session"]["undo_summary"] is None


def test_older_writer_and_ambiguous_legacy_move_drop_history(listening_api) -> None:  # noqa: ANN001
    client, factory, _ = listening_api
    initial = client.put(URL, json=body(0, [TRACK_ONE, TRACK_ONE, TRACK_TWO])).json()
    moved = client.put(URL, json={**body(1, [TRACK_TWO, TRACK_ONE, TRACK_ONE]),
                                  "occurrence_ids": initial["occurrence_ids"][::-1]}).json()
    assert moved["undo_summary"]
    with factory.begin() as db:
        db.get(MusicListeningSession, "alice").revision += 1
    refreshed = client.get(URL).json()
    assert refreshed["undo_summary"] is None and refreshed["occurrence_ids"] != moved["occurrence_ids"]
    legacy = client.put(URL, json=body(3, [TRACK_ONE, TRACK_TWO, TRACK_ONE])).json()
    assert legacy["undo_summary"] is None and set(legacy["occurrence_ids"]).isdisjoint(refreshed["occurrence_ids"])


def test_undo_survives_file_backup_and_restart(tmp_path, monkeypatch) -> None:  # noqa: ANN001
    import sqlite3
    from contextlib import closing

    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session

    from app import db as database
    from app.config import settings
    from app.services.music_listening_session import MusicListeningSessionService

    monkeypatch.setattr(settings, "data_dir", tmp_path)
    path = tmp_path / settings.database_filename
    engine = create_engine(f"sqlite:///{path}")
    monkeypatch.setattr(database, "engine", engine)
    database.init_db()
    with Session(engine) as db:
        user = make_user("listener")
        db.add(user)
        db.add_all(LibraryItem(id=i, user_id=user.id, visibility="shared", title=i, kind="track",
                               status="available", duration=90) for i in (TRACK_ONE, TRACK_TWO))
        db.commit()
        service = MusicListeningSessionService(db)
        args = dict(current_index=0, position_seconds=7, repeat="one", shuffle=False)
        initial = service.replace(user, base_revision=0, item_ids=[TRACK_ONE, TRACK_TWO], **args)
        edited = service.replace(user, base_revision=1, item_ids=[TRACK_TWO, TRACK_ONE], **args)
    engine.dispose()
    backup = tmp_path / "backup.db"
    with closing(sqlite3.connect(path)) as source, closing(sqlite3.connect(backup)) as target:
        source.backup(target)
    database.validate_database_file(backup)
    monkeypatch.setattr(settings, "database_filename", backup.name)
    engine = create_engine(f"sqlite:///{backup}")
    monkeypatch.setattr(database, "engine", engine)
    database.init_db()
    with Session(engine) as db:
        restored = MusicListeningSessionService(db).undo(db.get(User, "listener"), base_revision=2,
                                                         queue_generation=edited.queue_generation)
        assert restored.occurrence_ids == initial.occurrence_ids
        assert restored.current_index == 1 and restored.position_seconds == 7
    engine.dispose()


def test_second_edit_replaces_inverse_and_restores_generated_origin(listening_api) -> None:  # noqa: ANN001
    client, _, _ = listening_api
    first = client.put(URL, json=body(0, [TRACK_ONE])).json()
    origin = {"source": "contextual_mix", "reason": "shared_genre"}
    moved = client.put(URL, json={
        **body(1, [TRACK_ONE, TRACK_TWO]),
        "entries": [{"kind": "track", "item_id": TRACK_ONE},
                    {"kind": "track", "item_id": TRACK_TWO, "provenance": origin}],
        "occurrence_ids": [*first["occurrence_ids"], None],
    }).json()
    flat = client.put(URL, json=body(2, [TRACK_ONE, TRACK_TWO], index=1, position=3)).json()
    assert "provenance" not in flat["entries"][1]
    assert client.post(URL + "/undo", json={"base_revision": 3, "queue_generation": moved["queue_generation"]}).status_code == 409
    undone = client.post(URL + "/undo", json={"base_revision": 3, "queue_generation": flat["queue_generation"]}).json()
    assert undone["entries"][1]["provenance"] == origin
    assert undone["occurrence_ids"] == moved["occurrence_ids"] and undone["undo_summary"] is None


def test_incompatible_history_keeps_session_available(listening_api) -> None:  # noqa: ANN001
    from sqlalchemy import text

    client, factory, _ = listening_api
    client.put(URL, json=body(0, [TRACK_ONE, TRACK_TWO])).raise_for_status()
    with factory.begin() as db:
        db.execute(text("ALTER TABLE music_queue_history ADD COLUMN unknown TEXT"))
    client.put(URL, json=body(1, [TRACK_TWO], position=9)).raise_for_status()
    session = client.get(URL).json()
    assert session.get("undo_summary") is None and session["position_seconds"] == 9
    assert client.post(URL + "/undo", json={"base_revision": 2, "queue_generation": 1}).status_code == 409
    with factory.begin() as db:
        assert db.scalar(text("SELECT revision FROM music_queue_history")) == 1


def test_unique_history_index_allows_independent_member_sessions(listening_api) -> None:  # noqa: ANN001
    from sqlalchemy import text

    client, factory, member = listening_api
    with factory.begin() as db:
        db.execute(text("CREATE UNIQUE INDEX unique_revision ON music_queue_history(revision)"))

    queues = {"alice": [TRACK_ONE], "bob": [TRACK_TWO]}
    for user_id, ids in queues.items():
        member["id"] = user_id
        client.put(URL, json=body(0, ids)).raise_for_status()

    for user_id, ids in queues.items():
        member["id"] = user_id
        session = client.get(URL).json()
        assert session["revision"] == 1
        assert [track["id"] for track in session["queue"]] == ids
    with factory.begin() as db:
        assert db.scalar(text("SELECT count(*) FROM music_queue_history")) == 0
