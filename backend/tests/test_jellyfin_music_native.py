"""Native Audio retains the music services' member and credential boundaries."""
import base64
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import select

from app import db as db_module
from app.config import settings
from app.main import app
from app.models import AppSettings, DeviceToken, LibraryItem, LibraryItemArtifact, MediaArtifact, MediaTitle, MemberAccess, MusicTrackOverride, PlaybackProgress, StorageRoot, User, utcnow
from app.routers import music_listening_session
from app.security import get_current_user, session_digest
from app.services.media_titles import jellyfin_id
from app.services import music_waveform
from title_support import ALICE, ALICE_TOKEN, BOB, BOB_TOKEN, ROOT, add_file, jellyfin_household, mediabrowser, uid

BASE = "/Lumina/Music"
ARTIST, ALBUM, ONE, TWO, HIDDEN = [uid(n) for n in range(850, 855)]


@pytest.fixture
def native(tmp_path):  # noqa: ANN001, ANN201
    jellyfin_household(tmp_path / "media")
    with db_module.SessionLocal.begin() as db:
        root = Path(db.get(StorageRoot, ROOT).path)
        db.add_all([MediaTitle(id=ARTIST, type="artist", key="native:artist", root_id=ROOT, name="Artist"),
                    MediaTitle(id=ALBUM, type="album", key="native:album", root_id=ROOT, parent_id=ARTIST, name="Album", year=2020,
                               images={"Primary": {"path": "native/cover.png"}})])
        db.flush()
        for item_id, owner, visibility, number in [(ONE, ALICE, "shared", 1), (TWO, ALICE, "shared", 2), (HIDDEN, BOB, "private", 3)]:
            add_file(db, root, f"native/{number}.flac", item_id=item_id, title_id=ALBUM, owner=owner, visibility=visibility,
                     kind="track", title=f"Track {number}", metadata={"artist": "Artist", "track_number": number,
                     "genres": ["Soul"], "lyrics": "[00:01.00]Synthetic lyric", "replaygain_track_peak": 0.8,
                     "replaygain_album_gain_db": -4}, probe={"audio_codec": "flac", "streams": []})
    client = TestClient(app, base_url="http://localhost")
    yield client
    client.close()


def call(client, method, path, *, token=ALICE_TOKEN, **kwargs):  # noqa: ANN001, ANN201
    return client.request(method, BASE + path, headers=mediabrowser(token) if token else {}, **kwargs)


def session_body(revision, ids, position=0):  # noqa: ANN001, ANN201
    return {"base_revision": revision, "item_ids": ids, "current_index": len(ids) - 1 if ids else None,
            "position_seconds": position, "repeat": "all", "shuffle": False, "active_output": {"kind": "browser"}}


def assert_native_track(track):  # noqa: ANN001, ANN201
    assert track["id"] in (ONE, TWO)
    assert track["audio_url"] == f"/Audio/{jellyfin_id(track['id'])}/stream"
    assert track["artwork_url"] == f"/Items/{jellyfin_id(ALBUM)}/Images/Primary"
    assert "/api/" not in str(track) and "ApiKey" not in str(track)


def test_playlist_crud_sharing_revisions_and_smart_tracks(native):  # noqa: ANN001
    body = {"name": "Saved queue", "shared": True, "item_ids": [jellyfin_id(TWO), ONE]}
    created = call(native, "POST", "/playlists", json=body)
    assert created.status_code == 200
    playlist = created.json()
    playlist_id = playlist["id"]
    assert playlist["can_edit"] and playlist["revision"] == 1 and playlist["count"] == 2
    listed = call(native, "GET", "/playlists", token=BOB_TOKEN).json()
    assert listed[0]["id"] == playlist_id and not listed[0]["can_edit"]
    tracks = call(native, "GET", f"/playlists/{jellyfin_id(playlist_id)}/tracks").json()
    assert [t["id"] for t in tracks] == [TWO, ONE]
    for track in tracks:
        assert_native_track(track)
    assert call(native, "PUT", f"/playlists/{playlist_id}", token=BOB_TOKEN, json={**body, "revision": 1}).status_code == 403
    assert call(native, "DELETE", f"/playlists/{playlist_id}", token=BOB_TOKEN).status_code == 403
    assert call(native, "PUT", f"/playlists/{playlist_id}", json={**body, "revision": 0}).status_code == 409
    assert call(native, "PUT", f"/playlists/{playlist_id}", json={**body, "name": "Renamed", "revision": 1}).json()["revision"] == 2
    smart = call(native, "POST", "/playlists", json={"name": "Smart", "rules": {"artist_id": jellyfin_id(ARTIST), "genres": ["Soul"], "year_from": 2019, "year_to": 2021}}).json()
    assert smart["rules"]["artist_id"] == ARTIST and smart["count"] is None
    assert {t["id"] for t in call(native, "GET", f"/playlists/{smart['id']}/tracks").json()} == {ONE, TWO}
    assert call(native, "POST", "/playlists", json={"name": "Forbidden", "item_ids": [HIDDEN]}).status_code == 404
    assert call(native, "DELETE", f"/playlists/{playlist_id}").json() == {"deleted": True}
    assert call(native, "GET", f"/playlists/{playlist_id}/tracks").status_code == 404


def test_member_queue_duplicates_rewind_conflict_and_visibility_pruning(native):  # noqa: ANN001
    ids = [jellyfin_id(ONE), TWO, ONE]
    saved = call(native, "PUT", "/session", json={**session_body(0, ids, 50),
                 "entries": [{"kind": "track", "item_id": item_id} for item_id in ids], "entry_index": 2})
    assert saved.status_code == 200
    assert [t["id"] for t in saved.json()["queue"]] == [ONE, TWO, ONE]
    assert_native_track(saved.json()["queue"][0])
    rewound = call(native, "PUT", "/session", json=session_body(1, ids, 7)).json()
    assert (rewound["revision"], rewound["position_seconds"]) == (2, 7)
    conflict = call(native, "PUT", "/session", json=session_body(1, [TWO], 1))
    assert conflict.status_code == 409
    assert conflict.json()["detail"]["code"] == "music_session_conflict"
    assert conflict.json()["detail"]["session"]["revision"] == 2
    assert_native_track(conflict.json()["detail"]["session"]["queue"][0])
    assert call(native, "GET", "/session", token=BOB_TOKEN).json()["queue"] == []
    with db_module.SessionLocal.begin() as db:
        item = db.get(LibraryItem, TWO)
        item.visibility, item.user_id = "private", BOB
    pruned = call(native, "GET", "/session").json()
    assert [t["id"] for t in pruned["queue"]] == [ONE, ONE]
    assert (pruned["removed_count"], pruned["current_index"], pruned["position_seconds"]) == (1, 1, 7)
    assert pruned["revision"] == 3


def test_browser_move_and_native_rewind_reject_stale_reversal(native):  # noqa: ANN001
    browser_app = FastAPI()
    music_listening_session.register(browser_app)

    def alice() -> User:
        with db_module.SessionLocal() as db:
            return db.get(User, ALICE)

    browser_app.dependency_overrides[get_current_user] = alice
    url = music_listening_session.URL
    original = [ONE, TWO, ONE]
    moved = [ONE, ONE, TWO]
    with TestClient(browser_app, base_url="http://localhost") as browser:
        initial = call(native, "PUT", "/session", json={**session_body(0, original, 48), "current_index": 0})
        assert initial.status_code == 200
        edit = browser.put(url, json={**session_body(1, moved, 48), "current_index": 0})
        assert edit.status_code == 200
        observed = call(native, "GET", "/session").json()
        assert [track["id"] for track in observed["queue"]] == moved
        rewind = call(native, "PUT", "/session", json={**session_body(observed["revision"], moved, 3), "current_index": 0})
        assert rewind.status_code == 200
        stale = browser.put(url, json={**session_body(2, original, 48), "current_index": 0})
        assert stale.status_code == 409
        current = stale.json()["detail"]["session"]
        assert (current["revision"], current["current_index"], current["position_seconds"]) == (3, 0, 3)
        assert [track["id"] for track in current["queue"]] == moved
        # A deliberate replacement must use the new revision and live cursor.
        restored = browser.put(url, json={**session_body(3, original, 3), "current_index": 0})
        assert restored.status_code == 200
        final = call(native, "GET", "/session").json()
        assert [track["id"] for track in final["queue"]] == original
        assert (final["revision"], final["current_index"], final["position_seconds"]) == (4, 0, 3)


def test_native_session_round_trips_bounded_generated_provenance(native):  # noqa: ANN001
    saved = call(native, "PUT", "/session", json={
        **session_body(0, [ONE, TWO], 3),
        "entries": [
            {"kind": "track", "item_id": jellyfin_id(ONE)},
            {"kind": "track", "item_id": jellyfin_id(TWO),
             "provenance": {"source": "contextual_mix", "reason": "same_artist"}},
        ],
        "entry_index": 1,
    })
    assert saved.status_code == 200
    assert saved.json()["entries"][1]["provenance"] == {"source": "contextual_mix", "reason": "same_artist"}
    restored = call(native, "GET", "/session")
    assert restored.status_code == 200
    assert restored.json()["entries"][1]["provenance"] == {"source": "contextual_mix", "reason": "same_artist"}


def test_instant_mix_returns_visible_bounded_audio_for_music_seeds(native):  # noqa: ANN001
    headers = mediabrowser(ALICE_TOKEN)
    def mix(seed, **params):  # noqa: ANN001, ANN202
        return native.get(f"/Items/{jellyfin_id(seed)}/InstantMix", headers=headers, params=params)

    for seed in (ONE, ALBUM, ARTIST):
        response = mix(seed, userId=jellyfin_id(ALICE), limit=100, enableImages=True,
                       enableImageTypes="Primary,Disc,Thumb,Art")
        assert response.status_code == 200
        rows = response.json()["Items"]
        assert {row["Id"] for row in rows} == {jellyfin_id(ONE), jellyfin_id(TWO)}
        assert all(row["Type"] == "Audio" and row["MediaType"] == "Audio" for row in rows)
    assert mix(ONE).json()["Items"][0]["Id"] == jellyfin_id(ONE)
    assert len(mix(ALBUM, limit=1).json()["Items"]) == 1
    assert mix(ALBUM, limit=0).json()["Items"] == []
    with db_module.SessionLocal.begin() as db:
        db.add(MediaTitle(id=uid(888), type="artist", key="native:empty", root_id=ROOT, name="Empty Artist"))
    assert mix(uid(888)).json()["Items"] == []
    assert mix(HIDDEN).json()["Items"] == []
    assert mix(uid(99999)).json()["Items"] == []
    assert native.get(f"/Users/{jellyfin_id(BOB)}/Items/{jellyfin_id(ONE)}/InstantMix", headers=headers).status_code == 404
    assert mix(ONE, userId=jellyfin_id(BOB)).status_code == 404
    assert native.get(f"/Items/{jellyfin_id(ONE)}/InstantMix").status_code == 401


def test_native_metadata_lyrics_mixes_and_queue_mapping(native):  # noqa: ANN001
    track = call(native, "GET", f"/tracks/{jellyfin_id(ONE)}").json()
    assert_native_track(track)
    assert track["album_gain_db"] == -4 and track["peak"] == 0.8
    assert call(native, "GET", f"/tracks/{ONE}/lyrics").json()["cues"] == [{"start": 1.0, "text": "Synthetic lyric"}]
    queue = call(native, "POST", "/queue", json={"title_id": jellyfin_id(ALBUM)}).json()
    assert [t["id"] for t in queue] == [ONE, TWO]
    for kind in ("unplayed", "rotation", "radio"):
        mixed = call(native, "GET", f"/mixes/{kind}", params={"seed_id": jellyfin_id(ONE)})
        assert mixed.status_code == 200 and {t["id"] for t in mixed.json()} == {ONE, TWO}
    contextual = call(native, "GET", "/contextual-mix", params={
        "seed_kind": "track", "seed_id": jellyfin_id(ONE), "exclude_item_ids": jellyfin_id(ONE),
    })
    assert contextual.status_code == 200
    assert contextual.json()["seed"]["id"] == ONE
    assert [(entry["id"], entry["reason"]["code"]) for entry in contextual.json()["items"]] == [(TWO, "same_artist")]
    assert_native_track(contextual.json()["items"][0])
    assert call(native, "GET", f"/tracks/{HIDDEN}/lyrics").status_code == 404
    assert call(native, "GET", "/contextual-mix", params={"seed_kind": "track", "seed_id": HIDDEN}).status_code == 404


def test_native_waveform_maps_ids_and_preserves_the_private_web_contract(native):  # noqa: ANN001
    path = f"/tracks/{jellyfin_id(ONE)}/waveform"
    absent = call(native, "GET", path)
    assert (absent.status_code, absent.content, absent.headers["cache-control"]) == (204, b"", "private, no-store")

    encoded = base64.b64encode(bytes(range(256))).decode("ascii")
    with db_module.SessionLocal.begin() as db:
        artifact = db.scalar(select(MediaArtifact).join(
            LibraryItemArtifact, LibraryItemArtifact.artifact_id == MediaArtifact.id,
        ).where(LibraryItemArtifact.library_item_id == ONE))
        fingerprint = f"{artifact.size}:{artifact.mtime_ns}"
        artifact.probe = {"fingerprint": fingerprint, "waveform": {
            "version": 1, "analysis_revision": music_waveform.ANALYSIS_REVISION, "fingerprint": fingerprint, "peaks": encoded,
        }}
    response = call(native, "GET", path)
    assert response.headers["cache-control"] == "private, no-store"
    assert response.json() == {"version": 1, "peaks": encoded}
    assert call(native, "GET", f"/tracks/{jellyfin_id(HIDDEN)}/waveform").status_code == 404
    assert native.get(BASE + path).status_code == 401


def test_native_music_home_has_compact_resume_and_shared_layout(native):  # noqa: ANN001
    with db_module.SessionLocal.begin() as db:
        db.add(PlaybackProgress(id=uid(899), user_id=ALICE, item_id=ONE, plays=1, last_watched_at=utcnow()))

    playlist = call(native, "POST", "/playlists", json={"name": "Native Home", "item_ids": [ONE]}).json()
    assert call(native, "PUT", "/session", json=session_body(0, [ONE], 5)).status_code == 200
    home = call(native, "GET", "/home")
    assert home.status_code == 200
    payload = home.json()
    assert set(payload["resume"]) == {"state", "revision", "entry_index", "current_index", "position_seconds", "track"}
    assert payload["resume"] | {"track": None} == {
        "state": "playable", "revision": 1, "entry_index": 0, "current_index": 0, "position_seconds": 5.0, "track": None,
    }
    assert set(payload["resume"]["track"]) == {"id", "title", "artist", "album", "album_id", "artwork_url", "duration"}
    assert payload["resume"]["track"] | {"duration": None} == {
        "id": ONE, "title": "Track 1", "artist": "Artist", "album": "Album", "album_id": ALBUM,
        "artwork_url": f"/Items/{jellyfin_id(ALBUM)}/Images/Primary", "duration": None,
    }
    assert [entry["id"] for entry in payload["recent"]] == [ALBUM]
    assert payload["recent"][0]["poster_url"] == f"/Items/{jellyfin_id(ALBUM)}/Images/Primary"
    assert [entry["id"] for entry in payload["playlists"]] == [playlist["id"]]
    saved = call(native, "PUT", "/home/layout", json={"order": ["mixes"], "hidden": ["downloads"]})
    assert saved.json() == {"order": ["mixes", "resume", "recent", "playlists", "downloads"], "hidden": ["downloads"]}
    assert call(native, "GET", "/home").json()["layout"] == saved.json()
    assert call(native, "GET", "/home", token=BOB_TOKEN).json()["resume"] is None
    assert call(native, "PUT", "/home/layout", json={"order": ["mixes", "mixes"]}).status_code == 422


def test_jellyfin_music_view_supports_finamp_browse_without_leaking_tracks(native, monkeypatch):  # noqa: ANN001
    def get(path, *, token=ALICE_TOKEN, **params):  # noqa: ANN001, ANN202
        return native.get(path, params=params, headers=mediabrowser(token))

    views = get(f"/Users/{jellyfin_id(ALICE)}/Views").json()["Items"]
    music = next(view for view in views if view["CollectionType"] == "music")
    scope = {"ParentId": music["Id"], "Recursive": "true"}
    assert music["Type"] == "CollectionFolder"
    albums = get("/Items", IncludeItemTypes="MusicAlbum", **scope).json()["Items"]
    assert [album["Id"] for album in albums] == [jellyfin_id(ALBUM)]
    assert albums[0]["AlbumArtists"] == [{"Id": jellyfin_id(ARTIST), "Name": "Artist"}]
    assert [artist["Id"] for artist in get("/Artists/AlbumArtists", **scope).json()["Items"]] == [jellyfin_id(ARTIST)]
    assert [artist["Id"] for artist in get("/Artists", **scope).json()["Items"]] == [jellyfin_id(ARTIST)]
    assert get("/Items", IncludeItemTypes="Movie", **scope).json()["Items"] == []
    assert get("/Items", IncludeItemTypes="MusicAlbum", AlbumArtistIds=HIDDEN, **scope).json()["Items"] == []
    songs = get("/Items", IncludeItemTypes="Audio", ArtistIds=jellyfin_id(ARTIST), **scope).json()["Items"]
    assert {song["Id"] for song in songs} == {jellyfin_id(ONE), jellyfin_id(TWO)}
    assert [song["Id"] for song in get("/Items", IncludeItemTypes="Audio", Ids=f"{ONE},{HIDDEN}", **scope).json()["Items"]] == [jellyfin_id(ONE)]

    with db_module.SessionLocal.begin() as db:
        db.add(MemberAccess(user_id=BOB, sections=["movies"]))
    assert "music" not in {view["CollectionType"] for view in get("/UserViews", token=BOB_TOKEN).json()["Items"]}
    assert get(f"/Items/{music['Id']}", token=BOB_TOKEN).status_code == 404
    assert get("/Items", token=BOB_TOKEN, IncludeItemTypes="Audio", **scope).json()["Items"] == []

    monkeypatch.setattr(settings, "music_rework_enabled", False)
    assert "music" not in {view["CollectionType"] for view in get("/UserViews").json()["Items"]}
    assert get("/Items", IncludeItemTypes="Audio", **scope).json()["Items"] == []
    assert get("/Items", IncludeItemTypes="Audio").json()["Items"], "Legacy explicit Audio browse stays available"


def test_finamp_playback_advertises_and_serves_only_visible_library_lyrics(native):  # noqa: ANN001
    def get(path, token=ALICE_TOKEN):  # noqa: ANN001, ANN202
        return native.get(path, headers=mediabrowser(token))

    def lyrics(item_id):  # noqa: ANN001, ANN202
        return f"/Audio/{jellyfin_id(item_id)}/Lyrics"

    def lyric_codecs(item_id):  # noqa: ANN001, ANN202
        sources = get(f"/Items/{jellyfin_id(item_id)}/PlaybackInfo").json()["MediaSources"]
        return [stream["Codec"] for stream in sources[0]["MediaStreams"] if stream["Type"] == "Lyric"]

    with db_module.SessionLocal.begin() as db:
        db.add_all([
            MusicTrackOverride(item_id=ONE, fields={"lyrics": "[offset:-10]\n[00:01.295]Second cue\n[00:00.00]First cue"}),
            MusicTrackOverride(item_id=TWO, fields={"lyrics": "First line\nSecond line"}),
        ])

    assert lyric_codecs(ONE) == ["lrc"]
    timed = get(lyrics(ONE))
    assert timed.headers["Cache-Control"] == "private, no-store"
    assert timed.json() == {
        "Metadata": {"IsSynced": True},
        "Lyrics": [{"Start": 0, "Text": "First cue"}, {"Start": 12_850_000, "Text": "Second cue"}],
    }
    assert lyric_codecs(TWO) == ["txt"]
    assert get(lyrics(TWO)).json() == {
        "Metadata": {"IsSynced": False}, "Lyrics": [{"Text": "First line"}, {"Text": "Second line"}],
    }

    with db_module.SessionLocal.begin() as db:
        track = db.get(LibraryItem, TWO)
        track.metadata_json = {"artist": "Artist"}
        db.delete(db.get(MusicTrackOverride, TWO))

    assert lyric_codecs(TWO) == []
    absent = get(lyrics(TWO))
    assert (absent.status_code, absent.content) == (404, b"")
    hidden = get(lyrics(HIDDEN))
    assert (hidden.status_code, hidden.content) == (absent.status_code, absent.content)
    assert get(f"/Items/{jellyfin_id(HIDDEN)}/PlaybackInfo").status_code == 404
    assert get(lyrics(HIDDEN), BOB_TOKEN).json() == {
        "Metadata": {"IsSynced": True}, "Lyrics": [{"Start": 10_000_000, "Text": "Synthetic lyric"}],
    }
    assert get(lyrics(ALBUM)).status_code == 404
    assert native.get(lyrics(ONE)).status_code == 401


def test_finamp_original_file_obeys_audio_range_visibility_and_download_access(native, monkeypatch):  # noqa: ANN001
    url = f"/Items/{jellyfin_id(ONE)}/File"
    assert native.get(url).status_code == 401
    headers = mediabrowser(ALICE_TOKEN)
    response = native.get(url, headers={**headers, "Range": "bytes=0-3"})
    assert response.status_code == 206
    assert len(response.content) == 4
    assert response.headers["content-type"] in {"audio/flac", "audio/x-flac"}
    assert native.head(url, headers=headers).headers["content-length"] == "4096"
    assert native.get(f"/Items/{jellyfin_id(HIDDEN)}/File", headers=headers).status_code == 404
    assert native.get(f"/Items/{jellyfin_id(ALBUM)}/File", headers=headers).status_code == 404
    with db_module.SessionLocal.begin() as db:
        db.add(MemberAccess(user_id=BOB, can_download=False))
    assert native.get(url, headers=mediabrowser(BOB_TOKEN)).status_code == 403
    monkeypatch.setattr(settings, "music_rework_enabled", False)
    assert native.head(url, headers=headers).status_code == 200


def test_music_rework_switch_preserves_queue_and_layout(native, monkeypatch):  # noqa: ANN001
    assert call(native, "GET", "/home/capability", token=None).status_code == 401
    assert call(native, "GET", "/home/capability").json() == {"enabled": True}
    layout = {"order": ["mixes", "resume", "recent", "playlists", "downloads"], "hidden": ["downloads"]}
    assert call(native, "PUT", "/home/layout", json=layout).json() == layout
    snapshot = call(native, "PUT", "/session", json=session_body(0, [ONE, ONE, TWO], 23)).json()

    monkeypatch.setattr(settings, "music_rework_enabled", False)
    assert call(native, "GET", "/home/capability").json() == {"enabled": False}
    assert call(native, "GET", "/home").status_code == 404
    assert call(native, "PUT", "/home/layout", json={"order": [], "hidden": []}).status_code == 404
    assert call(native, "GET", "/contextual-mix", params={"seed_kind": "track", "seed_id": ONE}).status_code == 404
    assert call(native, "GET", "/session").json() == snapshot
    assert call(native, "GET", f"/tracks/{ONE}").status_code == 200

    monkeypatch.setattr(settings, "music_rework_enabled", True)
    assert call(native, "GET", "/home").json()["layout"] == layout
    assert call(native, "GET", "/session").json() == snapshot


def test_download_permission_conversion_ranges_and_native_auth(native, monkeypatch, tmp_path):  # noqa: ANN001
    from app.services import music_audio
    converted = tmp_path / "converted.flac"
    converted.write_bytes(b"fLaCconverted-audio")
    original = music_audio.playback_file
    formats = []

    def playback(source, format_):  # noqa: ANN001, ANN202
        formats.append(format_)
        return original(source, format_) if format_ == "native" else music_audio.PlaybackFile(converted, "audio/flac")

    monkeypatch.setattr(music_audio, "playback_file", playback)
    path = f"/tracks/{jellyfin_id(ONE)}/download"
    response = native.get(BASE + path, params={"format": "flac"}, headers={**mediabrowser(ALICE_TOKEN), "Range": "bytes=0-3"})
    assert (response.status_code, response.content) == (206, b"fLaC")
    assert response.headers["content-type"] == "audio/flac"
    assert response.headers["content-range"] == f"bytes 0-3/{converted.stat().st_size}"
    assert call(native, "HEAD", path).headers["content-length"] == "4096"
    assert call(native, "GET", path, token=None).status_code == 401
    assert call(native, "GET", f"/tracks/{HIDDEN}/download").status_code == 404
    assert call(native, "GET", path, params={"format": "bogus"}).status_code == 400
    with db_module.SessionLocal.begin() as db:
        db.add(MemberAccess(user_id=ALICE, can_download=False))
    before = len(formats)
    assert call(native, "GET", path, params={"format": "flac"}).status_code == 403
    assert call(native, "HEAD", path).status_code == 403
    assert len(formats) == before
    assert native.get("/api/music/playlists", headers=mediabrowser(ALICE_TOKEN)).status_code == 401


def test_opt_in_revocation_and_browser_credentials_do_not_cross_boundary(native):  # noqa: ANN001
    assert call(native, "GET", "/playlists", token=None).status_code == 401
    with db_module.SessionLocal.begin() as db:
        token = db.scalar(select(DeviceToken).where(DeviceToken.token_digest == session_digest(BOB_TOKEN)))
        token.kind = "agent"
    assert native.get(BASE + "/playlists", headers={"Authorization": f"Bearer {BOB_TOKEN}"}).status_code == 401
    assert native.get("/api/music/playlists", headers={"Authorization": f"Bearer {BOB_TOKEN}"}).status_code == 200
    with db_module.SessionLocal.begin() as db:
        db.delete(db.scalar(select(DeviceToken).where(DeviceToken.token_digest == session_digest(ALICE_TOKEN))))
    assert call(native, "GET", "/session").status_code == 401
    assert call(native, "GET", f"/titles/{ALBUM}/quality").status_code == 401
    with db_module.SessionLocal.begin() as db:
        db.scalar(select(AppSettings)).jellyfin_enabled = False
    assert call(native, "GET", "/playlists", token=BOB_TOKEN).status_code == 404
    assert call(native, "GET", f"/titles/{ALBUM}/quality", token=BOB_TOKEN).status_code == 404


def test_sonos_uses_acknowledged_handoff_owner_control_and_revoke(native, monkeypatch):  # noqa: ANN001
    from app.services import music_sonos, public_address
    queued, controls = [], []
    monkeypatch.setattr(public_address, "local_origin", lambda: "http://speaker-reachable.test")
    monkeypatch.setattr(music_sonos.service, "discover", lambda: [{"id": "speaker", "name": "Room", "model": "Synthetic", "coordinator_id": "speaker"}])
    monkeypatch.setattr(music_sonos.service, "play_queue", lambda speaker, tracks: queued.extend(tracks) or {"ok": True})
    monkeypatch.setattr(music_sonos.service, "status", lambda speaker: {"playing": True, "track": {"track_number": 1}})
    monkeypatch.setattr(music_sonos.service, "control", lambda speaker, action, value: controls.append((action, value)) or {"ok": True})
    assert call(native, "GET", "/sonos").json()[0]["id"] == "speaker"
    call(native, "PUT", "/session", json=session_body(0, [ONE, TWO], 3))
    cast_body = {"speaker_id": "speaker", "item_ids": [jellyfin_id(ONE), TWO], "base_revision": 1, "current_index": 0, "position_seconds": 3}
    result = call(native, "POST", "/cast", json=cast_body)
    assert result.status_code == 200
    output = result.json()
    assert output["queue_indices"] == [0, 1] and output["session"]["revision"] == 2
    assert output["session"]["active_output"]["kind"] == "sonos"
    assert_native_track(output["session"]["queue"][0])
    assert len(queued) == 2 and controls == [("seek", 3)]
    ticket = output["ticket_id"]
    assert call(native, "GET", f"/cast/{ticket}/status").status_code == 200
    assert call(native, "POST", f"/cast/{ticket}/control", token=BOB_TOKEN, json={"action": "pause"}).status_code == 404
    conflict = call(native, "POST", "/cast", json={**cast_body, "item_ids": [TWO]})
    assert conflict.status_code == 409 and conflict.json()["detail"]["code"] == "music_session_conflict"
    assert_native_track(conflict.json()["detail"]["session"]["queue"][0])
    assert call(native, "POST", f"/cast/{ticket}/control", json={"action": "stop"}).status_code == 200
    assert call(native, "GET", f"/cast/{ticket}/status").status_code == 404


def test_native_collection_quality_reuses_visible_weighted_source_facts(native):  # noqa: ANN001
    from app.models import LibraryItemArtifact, MediaArtifact

    with db_module.SessionLocal.begin() as db:
        for item_id, duration, codec, depth, rate, bitrate in [
            (ONE, 100, "flac", 24, 96000, 1800000), (TWO, 300, "aac", 32, 44100, 256000),
            (HIDDEN, 100, "hidden", 64, 192000, 99000000),
        ]:
            db.get(LibraryItem, item_id).duration = duration
            artifact = db.scalar(select(MediaArtifact).join(LibraryItemArtifact, LibraryItemArtifact.artifact_id == MediaArtifact.id).where(LibraryItemArtifact.library_item_id == item_id))
            artifact.probe = {"audio_codec": codec, "streams": [{"type": "audio", "codec": codec, "sample_rate": rate, "bit_depth": depth, "bit_rate": bitrate}]}
    album = call(native, "GET", f"/titles/{jellyfin_id(ALBUM)}/quality")
    assert album.status_code == 200
    quality = album.json()
    assert quality["album"] == {"track_count": 2, "codecs": ["aac", "flac"], "bit_depths": [24], "sample_rates": [44100, 96000], "bitrate_kbps": 642, "formats_complete": True}
    assert set(quality["tracks"]) == {jellyfin_id(ONE), jellyfin_id(TWO)}
    assert quality["tracks"][jellyfin_id(ONE)]["bit_depth"] == 24
    assert quality["tracks"][jellyfin_id(TWO)]["bit_depth"] is None
    artist = call(native, "GET", f"/titles/{ARTIST}/quality").json()
    assert artist["albums"] == {jellyfin_id(ALBUM): quality["album"]}
    assert artist["album"] is None and artist["tracks"] == {}
    assert call(native, "GET", f"/titles/{ALBUM}/quality", token=None).status_code == 401
    assert call(native, "GET", f"/titles/{ONE}/quality").status_code == 404
    assert call(native, "GET", f"/titles/{uid(999999)}/quality").status_code == 404
    with db_module.SessionLocal.begin() as db:
        for item_id in (ONE, TWO):
            db.get(LibraryItem, item_id).visibility = "private"
            db.get(LibraryItem, item_id).user_id = BOB
    assert call(native, "GET", f"/titles/{ALBUM}/quality").status_code == 404


def test_native_undo_rebuilds_native_tracks_and_conflict(native):  # noqa: ANN001
    first = call(native, "PUT", "/session", json=session_body(0, [ONE, TWO])).json()
    edited = call(native, "PUT", "/session", json={
        **session_body(1, [jellyfin_id(TWO), ONE], 7), "occurrence_ids": first["occurrence_ids"][::-1],
    }).json()
    undo = {"base_revision": 2, "queue_generation": edited["queue_generation"]}
    restored = call(native, "POST", "/session/undo", json=undo).json()
    assert restored["current_index"] == 0 and restored["position_seconds"] == 7
    assert_native_track(restored["queue"][0])
    stale = call(native, "POST", "/session/undo", json=undo)
    assert stale.status_code == 409
    assert stale.json()["detail"]["session"] == restored
