"""Music scans populate discovery data without a listener opening a track."""
from pathlib import Path

import pytest

from app import db as db_module
from app.config import settings
from app.models import MediaArtifact
from app.services import music_waveform, probe_warming as pw
from test_audio_tags import music_fixture, needs_ffmpeg
from test_v1_titles import admin, media, scan  # noqa: F401


def _results():
    with db_module.SessionLocal() as db:
        return {a.relative_path: a.probe or {} for a in db.query(MediaArtifact)}


@needs_ffmpeg
def test_import_analyzes_when_quiet_and_resumes_after_restart(admin, media: Path, monkeypatch: pytest.MonkeyPatch):
    worker = pw.probe_warming
    monkeypatch.setattr(settings, "background_backfill_start_hour", None)
    monkeypatch.setattr(settings, "background_backfill_end_hour", None)
    # Drive the worker synchronously while the HTTP import uses its normal completion hook.
    assert worker.stop()
    worker._stop.clear()
    monkeypatch.setattr(pw.background_work, "_busy", lambda: False)
    monkeypatch.setattr(pw, "PROBE_BATCH_SIZE", 1)
    assert not worker.run_once()
    folder = media / "Music" / "Artist" / "Album"
    tags = {"artist": "Artist", "album": "Album"}
    for name in ("First", "Second"):
        music_fixture().write_track(folder / f"{name}.flac", {**tags, "title": name})
    assert scan(admin)["state"] == "succeeded"
    with monkeypatch.context() as m:
        m.setattr(pw.background_work, "_busy", lambda: True)
        assert not worker.run_once()
    for _ in range(5):
        assert worker.run_once()
        if any(music_waveform.peaks_from_probe(p) for p in _results().values()):
            break
    assert sum(bool(music_waveform.peaks_from_probe(p)) for p in _results().values()) == 1
    restarted = pw.ProbeWarming()
    with monkeypatch.context() as m:
        m.setattr(settings, "background_backfill_start_hour", 2)
        m.setattr(pw.background_work, "backfill_allowed", lambda: False)
        assert not restarted.run_once()
    assert restarted.run_once()
    complete = _results()
    assert len(complete) == 2
    for probe in complete.values():
        assert music_waveform.peaks_from_probe(probe) and isinstance(probe["loudness"]["i"], float)
    assert scan(admin)["state"] == "succeeded"
    assert not worker.run_once()
    assert _results() == complete
    # Older imports may have only a valid loudness result. Recover it without listener demand.
    with db_module.SessionLocal() as db:
        legacy = db.query(MediaArtifact).first()
        legacy.probe = {k: v for k, v in legacy.probe.items() if k != "waveform"}
        db.commit()
    recovery = pw.ProbeWarming()
    assert recovery.run_once()
    assert not recovery.run_once()
    assert _results() == complete
    path = folder / "First.flac"
    music_fixture().write_track(path, {**tags, "title": "First revised"})
    assert scan(admin)["state"] == "succeeded"
    for _ in range(4):
        if not worker.run_once():
            break
    updated = _results()
    key = path.relative_to(media).as_posix()
    assert updated[key]["fingerprint"] != complete[key]["fingerprint"]
    assert music_waveform.peaks_from_probe(updated[key])
    assert not worker.run_once()
