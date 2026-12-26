"""One subtitle track list per item; text tracks become cached WebVTT; nothing outside the item's folder."""
from __future__ import annotations

import os
import re
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from app import db as db_module
from app.config import settings
from app.models import LibraryItem
from app.services import local_playback_sessions as lps
from app.services import subtitle_tracks
from app.services.local_asr import AsrCanceledError
from app.services.media_artifacts import MediaArtifactService
from app.services.media_probe import MediaProbeService
from app.services.subtitle_tracks import list_tracks
from tests.test_v1_artifacts import _client, _download, household  # noqa: F401
from tests.test_v1_probe import make_media, pytestmark  # noqa: F401  (skips without ffmpeg)

SRT = "1\n00:00:00,500 --> 00:00:01,500\nHello there\n\n"
ASS_FIXTURE = Path(__file__).parent / "fixtures" / "positioned-subtitles.ass"
# ffmpeg's webvtt muxer omits zero hours (00:00.500), unlike the source SRT.
CUE_TIME = re.compile(r"(?:\d{2}:)?\d{2}:\d{2}\.\d{3} --> (?:\d{2}:)?\d{2}:\d{2}\.\d{3}")


def _with_subtitles(folder: Path) -> Path:
    clip = make_media(folder / "plain.mkv")
    (folder / "embedded.srt").write_text(SRT)
    out = folder / "movie.mkv"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(clip), "-i", str(folder / "embedded.srt"), "-map", "0", "-map", "1",
                    "-c", "copy", "-c:s", "srt", "-metadata:s:s:0", "language=eng", str(out)], check=True, timeout=60)
    return out


def _set_sidecars(item_id: str, entries: list) -> None:
    with db_module.SessionLocal() as db:
        item = db.get(LibraryItem, item_id)
        item.metadata_json = {**(item.metadata_json or {}), "lumina_subtitles": entries}
        db.commit()


def _with_ass(script: Path, body: str) -> tuple[Path, Path]:
    folder = script.parent
    clip = make_media(folder / "plain.mkv")
    script.write_text(body, encoding="utf-8")
    authored = folder / "authored.mkv"
    subprocess.run([
        "ffmpeg", "-v", "error", "-y", "-i", str(clip), "-i", str(script),
        "-map", "0", "-map", "1", "-c", "copy", str(authored),
    ], check=True, timeout=60)
    return clip, authored


def test_ass_positions_survive_webvtt_delivery(household: None) -> None:
    folder = settings.library_root / "alice"
    script = folder / "signs.ass"
    clip, authored = _with_ass(script, ASS_FIXTURE.read_text(encoding="utf-8"))
    out = folder / "movie.mkv"
    # Matroska preserves the millisecond offset that an ASS source file cannot represent.
    subprocess.run([
        "ffmpeg", "-v", "error", "-y", "-i", str(clip), "-itsoffset", "0.003", "-i", str(authored),
        "-map", "0", "-map", "1:s:0", "-c", "copy", str(out),
    ], check=True, timeout=60)
    item_id = _download("alice", out)
    _set_sidecars(item_id, [{"filename": script.name, "format": "ass"}])

    with _client("alice") as client:
        tracks = client.get(f"/api/library/{item_id}/subtitle-tracks").json()
        assert [track["id"] for track in tracks] == ["e:2", "s:0"]
        with db_module.SessionLocal() as db:
            artifact, _ = MediaArtifactService(db).artifact_for(item_id)
            fingerprint = artifact.probe["fingerprint"].replace(":", "-")
            old_cache = subtitle_tracks.subtitle_cache_root() / f"{artifact.id}-{fingerprint}-e2-layout1.vtt"
        old_cache.parent.mkdir(parents=True, exist_ok=True)
        old_cache.write_text("WEBVTT\n\n00:00.503 --> 00:01.503\nStale flattened cues.\n")
        old_sidecar = old_cache.with_name(
            old_cache.name.removesuffix("-e2-layout1.vtt") + f"-{script.stat().st_mtime_ns}-s0-layout1.vtt",
        )
        old_sidecar.write_text(old_cache.read_text())

        for track, offset in zip(tracks, (3, 0), strict=True):
            response = client.get(track["url"])
            assert response.status_code == 200
            dialogue_time = f"00:00.{500 + offset} --> 00:01.{500 + offset}"
            signs_time = f"00:01.{600 + offset} --> 00:01.{900 + offset}"
            left = " line:15.0000%,start position:10.0000% align:left"
            right = " line:30.0000%,start position:90.0000% align:right"
            center = " line:50.0000%,center position:50.0000% align:center"
            cues = [
                (dialogue_time + left, "Platform A"),
                (dialogue_time + right, "Platform B"),
                (dialogue_time, "Meet me downstairs."),
                (signs_time + left, "Same words"),
                (signs_time + right, "Same words"),
                (signs_time + center, r"<i>Platform\hC</i>"),
            ]
            assert response.text == "WEBVTT\n\n" + "\n\n".join(f"{timing}\n{text}" for timing, text in cues) + "\n"


def test_ass_ambiguous_occurrences_keep_decoded_webvtt(household: None) -> None:
    folder = settings.library_root / "alice"
    script = folder / "signs.ass"
    # The literal tag survives extraction but disappears from the VTT matching key.
    clip, authored = _with_ass(script, ASS_FIXTURE.read_text(encoding="utf-8") + (
        r"Dialogue: 0,0:00:01.92,0:00:01.99,Default,,0,0,0,,{\an7\pos(40,45)}Look here" "\n"
        r"Dialogue: 0,0:00:01.92,0:00:01.99,Default,,0,0,0,,{\an9\pos(360,90)}<i>Look here" "\n"
    ))
    out = folder / "movie.mkv"
    # The second identical sign starts 2 ms later, still inside the same ASS time bucket.
    subprocess.run([
        "ffmpeg", "-v", "error", "-y", "-i", str(clip), "-itsoffset", "0.001", "-i", str(authored),
        "-map", "0", "-map", "1:s:0", "-c", "copy",
        "-bsf:s", r"setts=pts=PTS+2*eq(N\,4):dts=DTS+2*eq(N\,4)", str(out),
    ], check=True, timeout=60)
    item_id = _download("alice", out)
    with _client("alice") as client:
        response = client.get(f"/api/library/{item_id}/subtitle-tracks/e:2.vtt")
    assert response.status_code == 200
    cues = [
        ("00:00.501 --> 00:01.501 line:15.0000%,start position:10.0000% align:left", "Platform A"),
        ("00:00.501 --> 00:01.501 line:30.0000%,start position:90.0000% align:right", "Platform B"),
        ("00:00.501 --> 00:01.501", "Meet me downstairs."),
        ("00:01.601 --> 00:01.901", "Same words"),
        ("00:01.603 --> 00:01.903", "Same words"),
        ("00:01.603 --> 00:01.903 line:50.0000%,center position:50.0000% align:center", r"<i>Platform\hC</i>"),
        ("00:01.921 --> 00:01.991", "Look here"),
        ("00:01.921 --> 00:01.991", "<i>Look here"),
    ]
    assert response.text == "WEBVTT\n\n" + "\n\n".join(f"{timing}\n{text}" for timing, text in cues) + "\n"


def test_embedded_and_sidecar_tracks_list_and_convert(household: None, monkeypatch: pytest.MonkeyPatch) -> None:
    folder = settings.library_root / "alice"
    item_id = _download("alice", _with_subtitles(folder))
    (folder / "movie.en.srt").write_text(SRT.replace("Hello", "Sidecar"))
    _set_sidecars(item_id, [{"filename": "movie.en.srt", "language": "eng", "forced": False, "hearing_impaired": True, "default": False, "format": "srt"}])
    with _client("alice") as client:
        tracks = client.get(f"/api/library/{item_id}/subtitle-tracks").json()
        assert [(t["id"], t["origin"], t["format"], t["language"], t["label"]) for t in tracks] == [
            ("e:2", "embedded", "text", "eng", "English"), ("s:0", "sidecar", "text", "eng", "English · SDH")]
        preview = client.get(f"/api/library/{item_id}/playback-tracks")
        assert preview.status_code == 200
        assert preview.json()["embedded_tracks_known"] is True
        assert [track["codec"] for track in preview.json()["audio_tracks"]] == ["aac"]
        assert preview.json()["subtitle_tracks"] == tracks
        embedded = client.get(tracks[0]["url"])
        assert embedded.status_code == 200 and embedded.headers["content-type"].startswith("text/vtt")
        assert embedded.text.startswith("WEBVTT") and CUE_TIME.search(embedded.text) and "Hello there" in embedded.text
        assert "Sidecar there" in client.get(tracks[1]["url"]).text
        with monkeypatch.context() as failed_probe:
            failed_probe.setattr(MediaProbeService, "cached_facts", lambda *_: {"error": "ffprobe_unavailable"})
            preview = client.get(f"/api/library/{item_id}/playback-tracks")
        assert preview.status_code == 200
        assert preview.json() == {"embedded_tracks_known": False, "audio_tracks": [], "subtitle_tracks": [tracks[1]]}
    assert len(list(subtitle_tracks.subtitle_cache_root().glob("*.vtt"))) == 2

    def no_extraction(*args, **kwargs):  # noqa: ANN002, ANN003
        raise AssertionError("must be served from the cache")

    monkeypatch.setattr(subtitle_tracks, "_extract", no_extraction)
    with _client("alice") as client:
        assert client.get(tracks[0]["url"]).status_code == 200


def test_cold_embedded_requests_share_one_extraction_per_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(subtitle_tracks, "subtitle_cache_root", lambda: tmp_path / "cache")
    first = _with_subtitles(tmp_path / "first")
    second = _with_subtitles(tmp_path / "second")

    def read(source: Path) -> str:
        return subtitle_tracks.vtt_body(
            "e:2", facts={"streams": [{"index": 2, "type": "subtitle", "codec": "subrip"}]},
            sidecar_entries=[], source=source, root=tmp_path, artifact_id=source.parent.name,
            fingerprint="version", ffmpeg="ffmpeg",
        )

    # Failure must leave the same cache key available for a fresh attempt.
    with pytest.raises(subtitle_tracks.SubtitleError, match="subtitle_failed"):
        read(first.with_name("missing.mkv"))

    run = subprocess.run
    launches: list[Path] = []
    concurrent = threading.Barrier(2, timeout=10)

    def counted_run(command, **kwargs):
        launches.append(Path(command[command.index("-i") + 1]))
        concurrent.wait()  # Both files must be able to use the two slots together.
        return run(command, **kwargs)

    monkeypatch.setattr(subprocess, "run", counted_run)
    with ThreadPoolExecutor(max_workers=9) as pool:
        bodies = list(pool.map(read, [first] * 8 + [second]))
    assert launches.count(first) == launches.count(second) == 1
    assert all(body.startswith("WEBVTT") and "Hello there" in body for body in bodies)
    assert len(set(bodies[:8])) == 1


@pytest.mark.parametrize("outcome", ["failure", "cancel_owner", "cancel_both", "success"])
def test_cold_embedded_waiter_promotes_paused_backfill(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, outcome: str) -> None:
    monkeypatch.setattr(subtitle_tracks, "subtitle_cache_root", lambda: tmp_path)
    paused = threading.Event()
    cancelled = threading.Event()
    attempts = []

    def extract(ffmpeg, args, stream, cache, *, background, backfill, interactive, **kwargs):
        attempts.append(background)
        if len(attempts) == 1:
            assert background and backfill and not interactive()
            paused.set()
            deadline = time.monotonic() + 5
            while not interactive():
                assert time.monotonic() < deadline, "backfill was not promoted"
                time.sleep(0.005)
            if outcome == "failure":
                raise OSError("internal detail")
            if outcome.startswith("cancel"):
                cancelled.set()
                raise AsrCanceledError()
        cache.write_text("WEBVTT\n")

    def check_active():
        if cancelled.is_set():
            raise AsrCanceledError()

    def read(**kwargs):
        return subtitle_tracks.vtt_body(
            "e:2", facts={"streams": [{"index": 2, "type": "subtitle", "codec": "subrip"}]},
            sidecar_entries=[], source=tmp_path / "movie.mkv", root=tmp_path, artifact_id="movie",
            fingerprint="version", ffmpeg="ffmpeg", **kwargs,
        )

    monkeypatch.setattr(subtitle_tracks, "_extract", extract)
    with ThreadPoolExecutor(max_workers=1) as pool:
        owner = pool.submit(read, background=True, backfill=True)
        assert paused.wait(5)
        if outcome == "failure":
            for request in (read, owner.result):
                with pytest.raises(subtitle_tracks.SubtitleError, match="^subtitle_failed$"):
                    request()
        elif outcome == "cancel_both":
            with pytest.raises(AsrCanceledError):
                read(background=True, interactive=lambda: True, check_active=check_active)
            with pytest.raises(AsrCanceledError):
                owner.result()
        elif outcome == "cancel_owner":
            assert read() == "WEBVTT\n"
            with pytest.raises(AsrCanceledError):
                owner.result()
        else:
            assert read() == owner.result() == "WEBVTT\n"
    assert attempts == ([True, False] if outcome == "cancel_owner" else [True])


def test_hostile_track_ids_and_sidecars_never_escape(household: None) -> None:
    folder = settings.library_root / "alice"
    item_id = _download("alice", _with_subtitles(folder))
    secret = folder.parent / "secret.srt"
    secret.write_text(SRT)
    (folder / "linked.srt").symlink_to(secret)
    (folder / ".hidden.srt").write_text(SRT)
    _set_sidecars(item_id, [{"filename": "../secret.srt"}, {"filename": "linked.srt", "format": "srt"}, {"filename": ".hidden.srt"}, "junk", {"filename": 7}])
    with _client("alice") as client:
        listed = [t["id"] for t in client.get(f"/api/library/{item_id}/subtitle-tracks").json()]
        assert listed == ["e:2", "s:1"]  # unsafe names are never offered; indexes stay positional
        for track in ("s:0", "s:1", "s:2", "s:3", "s:4", "s:99", "t:0f8fad5b-d9cb-469f-a165-70867728950e", "i:2", "e:0", "e:1", "e:99", "x:1", "e:-1", "e:1a"):
            assert client.get(f"/api/library/{item_id}/subtitle-tracks/{track}.vtt").status_code == 404, track  # s:1 is a symlink
        assert client.get(f"/api/library/{item_id}/subtitle-tracks/s:..%2F..%2Fsecret.vtt").status_code == 404
    with _client("bob") as bob:
        assert bob.get(f"/api/library/{item_id}/subtitle-tracks").status_code == 404
        assert bob.get(f"/api/library/{item_id}/subtitle-tracks/e:2.vtt").status_code == 404


def test_image_tracks_are_listed_as_burn_in_only() -> None:
    facts = {"streams": [
        {"index": 3, "type": "subtitle", "codec": "hdmv_pgs_subtitle", "language": "eng", "title": None, "forced": True, "default": False, "hearing_impaired": False},
        {"index": 4, "type": "subtitle", "codec": "eia_608", "language": None, "title": None, "forced": False, "default": False, "hearing_impaired": False},
    ]}
    (track,) = list_tracks(facts, LibraryItem(id="i1", metadata_json={}))
    assert (track.id, track.format, track.url, track.forced, track.label) == ("i:3", "image", None, True, "English · Forced · Burned in")


def test_cr_prefix_track_titles_are_clean_display_labels_without_touching_custom_titles() -> None:
    titles = [
        ("CR_English", False, False),
        ("CR_Portuguese(Brazil)", False, False),
        ("CR_Spanish(Latin_America)", False, False),
        ("Director_Commentary", True, True),
        ("CC_English", False, False),
    ]
    facts = {"streams": [
        {
            "index": index, "type": "subtitle", "codec": "subrip", "language": "eng", "title": title,
            "forced": forced, "default": False, "hearing_impaired": hearing_impaired,
        }
        for index, (title, forced, hearing_impaired) in enumerate(titles)
    ]}

    assert [track.label for track in list_tracks(facts, LibraryItem(id="i1", metadata_json={}))] == [
        "English",
        "Portuguese (Brazil)",
        "Spanish (Latin America)",
        "Director_Commentary · Forced · SDH",
        "CC_English",
    ]


def test_reap_prunes_the_subtitle_cache_oldest_first(monkeypatch: pytest.MonkeyPatch) -> None:
    root = subtitle_tracks.subtitle_cache_root()
    root.mkdir(parents=True)
    for n, age in enumerate((300, 200, 100)):
        path = root / f"a-{n}.vtt"
        path.write_bytes(b"x" * 100)
        os.utime(path, (time.time() - age, time.time() - age))
    monkeypatch.setattr(subtitle_tracks, "CACHE_MAX_BYTES", 150)
    lps.LocalPlaybackSessions().reap()
    assert sorted(p.name for p in root.iterdir()) == ["a-2.vtt"]
