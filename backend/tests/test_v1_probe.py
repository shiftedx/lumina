"""Local media is probed with ffprobe and offered the playback path it actually supports."""
from __future__ import annotations

import base64
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from app import db as db_module
from app.config import settings
from app.models import MediaArtifact, User
from app.services import media_probe
from app.services import music_waveform
from app.services.user_settings import UserSettingsService
from tests.test_v1_artifacts import _client, _download, household  # noqa: F401

pytestmark = pytest.mark.skipif(not (shutil.which("ffmpeg") and shutil.which("ffprobe")), reason="ffmpeg/ffprobe not installed")


def make_media(path: Path, vcodec: str = "libx264", acodec: str = "aac", fmt: str | None = None, seconds: int = 2, size: str = "160x120") -> Path:
    """Tiny synthetic clip from lavfi test sources."""
    path.parent.mkdir(parents=True, exist_ok=True)
    cmd = ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc2=size={size}:rate=15:duration={seconds}",
           "-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}", "-c:v", vcodec, "-c:a", acodec, "-shortest"]
    if vcodec in {"libx264", "libx265"}:
        cmd += ["-pix_fmt", "yuv420p", "-g", "15"]
    if fmt:
        cmd += ["-f", fmt]
    subprocess.run([*cmd, str(path)], check=True, timeout=60)
    return path


def _options(item_id: str, user: str = "alice", profiles: str | None = None, **params: object):
    with _client(user) as client:
        return client.get(f"/api/library/{item_id}/playback-options", params=({"profiles": profiles} if profiles else {}) | params)


def test_direct_mp4_range_seek(household: None) -> None:
    media = make_media(settings.library_root / "alice" / "clip.mp4")
    item_id = _download("alice", media)

    body = _options(item_id).json()
    assert body["mode"] == "direct"
    assert body["facts"]["video_codec"] == "h264" and body["facts"]["audio_codec"] == "aac"
    assert (body["facts"]["width"], body["facts"]["height"]) == (160, 120)
    assert 1.5 < body["facts"]["duration"] < 2.5

    original = media.read_bytes()
    with _client("alice") as client:
        partial = client.get(f"/api/library/{item_id}/media", headers={"Range": "bytes=100-199"})
        head = client.head(f"/api/library/{item_id}/media")
    assert partial.status_code == 206 and partial.content == original[100:200]
    assert head.status_code == 200 and head.headers["accept-ranges"] == "bytes"
    assert _options(item_id, "bob").status_code == 404  # private item stays private


def test_container_not_codec(household: None) -> None:
    if "libx265" not in subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], capture_output=True, text=True).stdout:
        pytest.skip("ffmpeg lacks libx265")
    # HEVC in Matroska named .mp4: the filename must not make it look browser-native.
    hevc = make_media(settings.library_root / "alice" / "hevc.mp4", vcodec="libx265", acodec="ac3", fmt="matroska")
    mkv = make_media(settings.library_root / "alice" / "h264.mkv")
    hevc_id = _download("alice", hevc, remote_id="hevc")
    mkv_id = _download("alice", mkv, remote_id="mkv")

    hevc_plan = _options(hevc_id).json()
    assert hevc_plan["mode"] == "transcode"
    assert hevc_plan["reason"] == "VideoCodecNotSupported,AudioCodecNotSupported"
    assert "matroska" in hevc_plan["facts"]["container"]
    mkv_plan = _options(mkv_id).json()
    assert (mkv_plan["mode"], mkv_plan["reason"]) == ("remux", "ContainerNotSupported")


def test_probe_corrupt_timeout_safe(household: None, monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    corrupt = settings.library_root / "alice" / "broken.mp4"
    corrupt.parent.mkdir(parents=True, exist_ok=True)
    corrupt.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"\xff" * 4096)
    good = make_media(settings.library_root / "alice" / "good.mp4")
    corrupt_id = _download("alice", corrupt, remote_id="broken")
    good_id = _download("alice", good, remote_id="good")

    body = _options(corrupt_id).json()
    assert (body["mode"], body["reason"], body["facts"]) == ("unavailable", "probe_failed", None)

    # A hanging prober is killed at the timeout and reported, not waited on forever.
    hang = tmp_path / "ffprobe"
    hang.write_text(f"#!{sys.executable}\nimport time\ntime.sleep(30)\n")
    hang.chmod(0o755)
    real_tool = media_probe.media_tool
    monkeypatch.setattr(media_probe, "media_tool", lambda db, name: str(hang))
    monkeypatch.setattr(media_probe, "PROBE_TIMEOUT_SECONDS", 0.5)
    corrupt.write_bytes(b"changed")  # new fingerprint forces a re-probe
    assert _options(corrupt_id).json()["reason"] == "probe_timeout"

    # Other items continue, and a cached probe is reused without spawning ffprobe again.
    monkeypatch.setattr(media_probe, "media_tool", real_tool)
    assert _options(good_id).json()["mode"] == "direct"
    calls: list[Path] = []
    monkeypatch.setattr(media_probe, "run_ffprobe", lambda tool, path: calls.append(path) or {})
    assert _options(good_id).json()["mode"] == "direct" and calls == []
    with db_module.SessionLocal() as db:
        assert all(row.probe and row.probe["fingerprint"] for row in db.query(MediaArtifact).all())


def test_old_successful_caches_are_reprobed_once(household: None, monkeypatch: pytest.MonkeyPatch) -> None:
    item_id = _download("alice", make_media(settings.library_root / "alice" / "clip.mp4"))
    assert _options(item_id).status_code == 200
    with db_module.SessionLocal() as db:
        artifact = db.query(MediaArtifact).one()
        assert [s["type"] for s in artifact.probe["streams"]] == ["video", "audio"]
        artifact.probe = {key: value for key, value in artifact.probe.items() if key != "streams"}  # legacy cache
        db.commit()
    assert _options(item_id).json()["mode"] == "direct"
    with db_module.SessionLocal() as db:
        artifact = db.query(MediaArtifact).one()
        assert "streams" in artifact.probe and artifact.probe["_probe_cache_version"] == media_probe.PROBE_CACHE_VERSION
        artifact.probe = {
            **{key: value for key, value in artifact.probe.items() if key != "_probe_cache_version"},
            "loudness": {"i": -20.0, "tp": -2.0},
            "waveform": {
                "version": 1,
                "analysis_revision": music_waveform.ANALYSIS_REVISION,
                "fingerprint": artifact.probe["fingerprint"],
                "peaks": base64.b64encode(bytes(range(256))).decode("ascii"),
            },
            "_scan_fingerprint": "scan-current",
        }
        db.commit()
    calls: list[Path] = []
    original = media_probe.run_ffprobe
    monkeypatch.setattr(media_probe, "run_ffprobe", lambda tool, path: calls.append(path) or original(tool, path))
    recovered = _options(item_id).json()
    assert recovered["mode"] == "direct" and "_probe_cache_version" not in recovered["facts"]
    assert len(calls) == 1
    with db_module.SessionLocal() as db:
        refreshed = db.query(MediaArtifact).one().probe
        assert refreshed["loudness"] == {"i": -20.0, "tp": -2.0}
        assert refreshed["waveform"]["fingerprint"] == refreshed["fingerprint"]
        assert refreshed["_scan_fingerprint"] == "scan-current"
    assert _options(item_id).json()["mode"] == "direct" and len(calls) == 1

    # Any media fingerprint change starts a new artifact fact record, so an
    # old picture can never be attributed to different audio bytes.
    media = settings.library_root / "alice" / "clip.mp4"
    media.write_bytes(media.read_bytes() + b"changed")
    assert _options(item_id).json()["mode"] == "direct"
    with db_module.SessionLocal() as db:
        assert "waveform" not in db.query(MediaArtifact).one().probe


def test_profiles_ceiling_audio_tracks_and_quality_rungs(household: None) -> None:
    item_id = _download("alice", make_media(settings.library_root / "alice" / "hd.mp4", size="1280x720"), remote_id="hd")
    body = _options(item_id).json()
    assert (body["mode"], body["quality_heights"]) == ("direct", [480])
    assert body["audio_tracks"] == [{"index": 1, "language": None, "label": "Track 1 · mono · AAC", "codec": "aac", "channels": 1, "default": True}]

    with db_module.SessionLocal() as db:  # the member's playback ceiling now applies to library playback
        record = UserSettingsService(db).ensure_for_user(db.get(User, "alice"))
        record.ui_prefs = {"playback_max_height": 480}
        db.commit()
    capped = _options(item_id).json()
    assert (capped["mode"], capped["reason"], capped["quality_heights"]) == ("transcode", "VideoResolutionNotSupported", [480])
    assert _options(item_id, "bob").status_code == 404

    if "libx265" not in subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], capture_output=True, text=True).stdout:
        return
    hevc_id = _download("alice", make_media(settings.library_root / "alice" / "hevc.mp4", vcodec="libx265", size="320x240"), remote_id="hevc")
    assert _options(hevc_id).json()["mode"] == "transcode"
    assert _options(hevc_id, profiles="mp4-avc-aac,mp4-hevc-aac").json()["mode"] == "direct"


def test_advisory_bandwidth_budget_changes_only_the_initial_automatic_decision(household: None, monkeypatch: pytest.MonkeyPatch) -> None:
    item_id = _download("alice", make_media(settings.library_root / "alice" / "budget.mp4"), remote_id="budget")
    facts = {
        "container": "mov,mp4,m4a,3gp,3g2,mj2", "video_codec": "h264", "audio_codec": "aac", "width": 1920, "height": 1080,
        "duration": 120.0, "bit_rate": 8_000_000,
        "streams": [
            {"index": 0, "type": "video", "codec": "h264", "width": 1920, "height": 1080},
            {"index": 1, "type": "audio", "codec": "aac", "channels": 2, "default": True},
        ],
    }
    monkeypatch.setattr(media_probe.MediaProbeService, "facts", lambda _self, _item: facts)

    assert _options(item_id).json()["mode"] == "direct"
    assert _options(item_id, bandwidth_bps=99_999).status_code == 422
    constrained = _options(item_id, bandwidth_bps=2_000_000)
    assert constrained.status_code == 200
    assert constrained.json()["reason"] == "ContainerBitrateExceedsLimit"

    # An explicit player height wins over the transient browser hint at the public session boundary.
    with _client("alice") as client:
        manual = client.post(f"/api/library/{item_id}/playback-sessions?bandwidth_bps=2000000", json={"max_height": 1080})
    assert manual.status_code == 409 and "does not need conversion" in manual.json()["detail"]

    with db_module.SessionLocal() as db:
        record = UserSettingsService(db).ensure_for_user(db.get(User, "alice"))
        record.ui_prefs = {"playback_max_height": 720}
        db.commit()
    # A saved member ceiling remains the authoritative choice; the transient network hint does not add a second cap.
    saved_ceiling = _options(item_id, bandwidth_bps=2_000_000).json()
    assert saved_ceiling["reason"] == "VideoResolutionNotSupported"
