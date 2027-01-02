"""Post-import probe warming and loudness analysis.

One background thread first drains missing or stale codec probes, then measures the loudness
of default audio tracks one file at a time. An item someone just opened jumps both queues. The
database is the durable queue, so a restart resumes either phase where it stopped. Imported music
waits for quiet and respects an optional maintenance window. Other unsolicited loudness work
requires a configured window. A changed file is probed again before analysis.
"""
from __future__ import annotations

import contextlib
import json
import logging
import math
import os
import re
import signal
import struct
import subprocess
import tempfile
import threading
from collections import deque
from pathlib import Path
from typing import Any

from sqlalchemy import and_, func, or_
from sqlalchemy.exc import OperationalError

from app.config import settings
from app.db import SessionLocal
from app.models import LibraryItem, LibraryItemArtifact, MediaArtifact, StorageRoot
from app.persistence import write_transaction
from app.services import library_import
from app.services.background_work import background_work
from app.services.local_playback_sessions import sessions
from app.services.media_artifacts import MediaArtifactService, artifact_file
from app.services.media_probe import LOCAL_INPUT_ARGS, MediaProbeService, media_tool
from app.services.m2ts_irap_index import m2ts_irap_indexes, pair_from_facts
from app.services import music_waveform

logger = logging.getLogger(__name__)
IDLE_SECONDS = 60
POLL_SECONDS = 0.1
WANTED_RETRY_SECONDS = 1
LOUDNESS_TIMEOUT_SECONDS = 3600  # of running time; time paused for video encodes does not count
LOUDNORM_JSON = re.compile(r"\{[^{}]*\"input_i\"[^{}]*\}")
SCAN_FINGERPRINT_KEY = "_scan_fingerprint"
PROBE_BATCH_SIZE = 32
WAVEFORM_SIZE = music_waveform.PEAK_COUNT
WAVEFORM_MAX_SECONDS = 30 * 60
WAVEFORM_SAMPLE_RATE = 64
WAVEFORM_SAMPLE_BYTES = 4
WAVEFORM_MAX_BYTES = WAVEFORM_MAX_SECONDS * WAVEFORM_SAMPLE_RATE * WAVEFORM_SAMPLE_BYTES
_UNSUPPORTED_WAVEFORM_TOOLS: set[str] = set()


def parse_loudnorm(text: str) -> dict[str, Any]:
    """loudnorm's JSON block -> {i, tp, lra}; silence and junk become errors, never infinities."""
    blocks = LOUDNORM_JSON.findall(text)
    try:
        data = json.loads(blocks[-1])
        i, tp, lra = (float(data[key]) for key in ("input_i", "input_tp", "input_lra"))
    except (IndexError, KeyError, TypeError, ValueError):
        return {"error": "measure_failed"}
    if not (math.isfinite(i) and math.isfinite(tp)):
        return {"error": "silent"}
    return {"i": round(i, 2), "tp": round(tp, 2), "lra": round(lra, 2) if math.isfinite(lra) else 0.0}


def _signal(process: subprocess.Popen, sig: int) -> None:
    with contextlib.suppress(ProcessLookupError):
        process.send_signal(sig)


def _wait_for_measurement(process: subprocess.Popen, *, stop: threading.Event, backfill: bool) -> str | None:
    """Share the background-work scheduler between plain and split-filter analysis."""
    ran, video_blocked = 0.0, False
    background_work.register(process, backfill=backfill)
    try:
        while process.poll() is None:
            if stop.is_set():
                return "stopped"
            if ran > LOUDNESS_TIMEOUT_SECONDS:
                return "timeout"
            blocked = background_work.sync(process, backfill=backfill)
            video_busy = sessions.video_encodes() > 0
            if video_busy:
                _signal(process, signal.SIGSTOP)
            elif video_blocked and not blocked:
                _signal(process, signal.SIGCONT)
            video_blocked, blocked = video_busy, blocked or video_busy
            with contextlib.suppress(subprocess.TimeoutExpired):
                process.wait(timeout=POLL_SECONDS)
            if not blocked:
                ran += POLL_SECONDS
    finally:
        background_work.unregister(process)
        if process.poll() is None:
            _signal(process, signal.SIGCONT)
            process.kill()
            process.wait()
    return None


def measure_loudness(
    ffmpeg: str, path: Path, stream_index: int, *, stop: threading.Event, backfill: bool = False,
) -> dict[str, Any] | None:
    """EBU R128 of one audio stream (loudnorm's first pass), or None when asked to stop.

    Runs niced and registered with the shared foreground gate. Paused time does not consume its timeout.
    """
    cmd = [
        ffmpeg, "-nostdin", "-hide_banner", "-nostats", "-threads", "1", "-filter_threads", "1",
        "-filter_complex_threads", "1", *LOCAL_INPUT_ARGS, "-i", str(path),
        "-map", f"0:{stream_index}", "-vn", "-sn", "-dn", "-af", "loudnorm=print_format=json", "-f", "null", "-",
    ]
    with tempfile.TemporaryFile() as stderr:
        process = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=stderr)
        with contextlib.suppress(OSError):  # background work: yield the CPU to playback and the UI
            os.setpriority(os.PRIO_PROCESS, process.pid, 19)
        outcome = _wait_for_measurement(process, stop=stop, backfill=backfill)
        if outcome == "stopped":
            return None
        if outcome == "timeout":
            return {"error": "timeout"}
        if process.returncode != 0:
            return {"error": "measure_failed"}
        stderr.seek(0, os.SEEK_END)
        stderr.seek(max(0, stderr.tell() - 8192))
        return parse_loudnorm(stderr.read().decode("utf-8", "replace"))


def _waveform_energy_peaks(raw: bytes) -> bytes | None:
    """Reduce bounded float energy samples to perceptually weighted relative RMS peaks."""
    if not raw or len(raw) > WAVEFORM_MAX_BYTES or len(raw) % WAVEFORM_SAMPLE_BYTES:
        return None
    samples = []
    for (energy,) in struct.iter_unpack("<f", raw):
        if not math.isfinite(energy):
            return None
        samples.append(max(0.0, energy))
    if len(samples) < WAVEFORM_SIZE:
        # A short recording may have fewer 64 Hz samples than display columns.
        # Interpolate its time axis rather than manufacturing a trailing silent gap.
        if len(samples) == 1:
            energies = [samples[0]] * WAVEFORM_SIZE
        else:
            energies = []
            for index in range(WAVEFORM_SIZE):
                position = index * (len(samples) - 1) / (WAVEFORM_SIZE - 1)
                lower = int(position)
                upper = min(lower + 1, len(samples) - 1)
                energies.append(samples[lower] + (samples[upper] - samples[lower]) * (position - lower))
    else:
        totals, counts = [0.0] * WAVEFORM_SIZE, [0] * WAVEFORM_SIZE
        for index, energy in enumerate(samples):
            bucket = min(WAVEFORM_SIZE - 1, index * WAVEFORM_SIZE // len(samples))
            totals[bucket] += energy
            counts[bucket] += 1
        energies = [total / count for total, count in zip(totals, counts, strict=True)]
    reference = sorted(energies)[math.ceil(WAVEFORM_SIZE * 0.99) - 1]
    if reference <= 0:
        reference = max(energies)
    if reference <= 0:
        return bytes(WAVEFORM_SIZE)
    return bytes(min(255, round(230 * (math.sqrt(energy / reference) ** 1.5))) for energy in energies)


def _waveform_eligible(facts: dict[str, Any]) -> bool:
    """Only analyze a complete, reasonably sized track waveform.

    The bounded energy branch downmixes, resamples, and trims defensively, but
    declining a file whose probe duration is unknown or exceeds the UI's useful
    range avoids silently presenting a waveform for only its first section.
    """
    duration = facts.get("duration")
    return isinstance(duration, (int, float)) and not isinstance(duration, bool) \
        and math.isfinite(duration) and 0 < duration <= WAVEFORM_MAX_SECONDS


def measure_loudness_and_waveform(
    ffmpeg: str, path: Path, stream_index: int, *, stop: threading.Event, backfill: bool = False,
) -> tuple[dict[str, Any], bytes | None] | None:
    """Measure loudness and 256 peaks in one bounded split-filter decode.

    The waveform branch emits at most 30 minutes of 64 Hz float energy, never
    source PCM. The source is squared before resampling so opposite stereo
    channels cannot cancel, then a robust relative RMS scale preserves contrast.
    """
    graph = (
        f"[0:{stream_index}]asplit=2[loudness][waveform];"
        "[loudness]loudnorm=print_format=json[loudness_out];"
        f"[waveform]aformat=channel_layouts=stereo,"
        f"aeval=exprs=(val(0)*val(0)+val(1)*val(1))/2:c=mono,aresample={WAVEFORM_SAMPLE_RATE},"
        f"atrim=duration={WAVEFORM_MAX_SECONDS},aformat=sample_fmts=flt[waveform_out]"
    )
    cmd = [
        ffmpeg, "-nostdin", "-hide_banner", "-nostats", "-threads", "1", "-filter_threads", "1",
        "-filter_complex_threads", "1", *LOCAL_INPUT_ARGS, "-i", str(path), "-filter_complex", graph,
        "-map", "[loudness_out]", "-f", "null", "-", "-map", "[waveform_out]",
        "-f", "f32le", "-ac", "1", "-ar", str(WAVEFORM_SAMPLE_RATE), "-",
    ]
    with tempfile.TemporaryFile() as stdout, tempfile.TemporaryFile() as stderr:
        process = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr)
        with contextlib.suppress(OSError):
            os.setpriority(os.PRIO_PROCESS, process.pid, 19)
        outcome = _wait_for_measurement(process, stop=stop, backfill=backfill)
        if outcome == "stopped":
            return None
        if outcome == "timeout":
            return {"error": "timeout"}, None
        stderr.seek(0, os.SEEK_END)
        stderr.seek(max(0, stderr.tell() - 8192))
        diagnostics = stderr.read().decode("utf-8", "replace")
        if process.returncode != 0:
            # Missing waveform filters fail during setup. Do not retry a failed full decode.
            if any(name in diagnostics for name in ("aeval", "aformat", "aresample")) and any(message in diagnostics for message in (
                "No such filter", "Option not found", "Error applying option", "Error setting option",
            )):
                _UNSUPPORTED_WAVEFORM_TOOLS.add(ffmpeg)
                return {"error": "unsupported_filter"}, None
            return {"error": "measure_failed"}, None
        loudness = parse_loudnorm(diagnostics)
        stdout.seek(0, os.SEEK_END)
        if stdout.tell() > WAVEFORM_MAX_BYTES:
            return loudness, None
        stdout.seek(0)
        return loudness, _waveform_energy_peaks(stdout.read())


class ProbeWarming:
    def __init__(self) -> None:
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._wanted: deque[str] = deque(maxlen=100)
        self._probe_ids: deque[str] = deque()
        self._music_ids: deque[str] = deque()
        self._music_generation = 0
        self._music_scan = -1
        self._music_cursor: str | None = None
        self._probe_generation = 0
        self._probes_drained_generation: int | None = None
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if self.after_import not in library_import.after_import_hooks:
            library_import.after_import_hooks.append(self.after_import)
        if self._thread and self._thread.is_alive():
            return
        self._music_generation += 1
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="probe-warming", daemon=True)
        self._thread.start()

    def stop(self) -> bool:
        self._stop.set()
        self._wake.set()
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=10)
        return self._thread is None or not self._thread.is_alive()

    def wake(self) -> None:
        self._wake.set()

    def after_import(self, run_id: str) -> None:
        """Queue changed artifacts directly; only a restarted driver needs the broad fallback."""
        changes = library_import.import_changes(run_id)
        if changes is not None:
            if changes.artifact_ids or changes.item_ids:
                self._probe_ids.extend(changes.artifact_ids)
                self._music_generation += 1
                self._wake.set()
            return
        self._music_generation += 1
        self._probe_generation += 1
        self._probe_ids.clear()
        self._wake.set()

    def prioritize(self, item_id: str) -> None:
        """Someone opened this item: measure it next."""
        if item_id not in self._wanted:
            self._wanted.append(item_id)
        self._wake.set()

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                worked = self.run_once()
            except Exception as exc:  # noqa: BLE001 - a bad file must not stop the worker
                logger.warning("Probe warming failed; retrying later: %.300s", repr(exc))
                worked = False
            if not worked:
                self._wake.wait(WANTED_RETRY_SECONDS if self._wanted else IDLE_SECONDS)
                self._wake.clear()

    @staticmethod
    def _needs_probe() -> Any:
        """SQL predicate for a new, changed or pre-stream-cache artifact."""
        fingerprint = func.json_extract(MediaArtifact.probe, "$.fingerprint")
        expected = func.printf("%d:%d", MediaArtifact.size, MediaArtifact.mtime_ns)
        acknowledged = func.json_extract(MediaArtifact.probe, f"$.{SCAN_FINGERPRINT_KEY}")
        stale = and_(
            MediaArtifact.size.is_not(None), MediaArtifact.mtime_ns.is_not(None),
            fingerprint.is_not(None), fingerprint != expected,
            or_(acknowledged.is_(None), acknowledged != expected),
        )
        incomplete = and_(
            func.json_type(MediaArtifact.probe, "$.streams").is_(None),
            func.json_extract(MediaArtifact.probe, "$.error").is_(None),
        )
        return or_(MediaArtifact.probe.is_(None), stale, incomplete)

    @staticmethod
    def _is_music(db, artifact_id: str) -> bool:  # noqa: ANN001
        return db.query(LibraryItem.id).join(
            LibraryItemArtifact, LibraryItemArtifact.library_item_id == LibraryItem.id,
        ).filter(
            LibraryItemArtifact.artifact_id == artifact_id,
            LibraryItem.kind.in_(("track", "audio")),
        ).first() is not None

    def _next_music(self, db) -> MediaArtifact | None:  # noqa: ANN001
        """Resume from stored probes after startup or an import, without rescanning on idle polls."""
        probe = MediaArtifact.probe
        pending = (
            db.query(MediaArtifact)
            .join(StorageRoot, StorageRoot.id == MediaArtifact.root_id)
            .filter(
                StorageRoot.enabled.is_(True), MediaArtifact.lifecycle == "available",
                db.query(LibraryItemArtifact.artifact_id)
                .join(LibraryItem, LibraryItem.id == LibraryItemArtifact.library_item_id)
                .filter(
                    LibraryItemArtifact.artifact_id == MediaArtifact.id,
                    LibraryItem.kind.in_(("track", "audio")), LibraryItem.status != "missing",
                ).exists(),
                func.json_extract(probe, "$.video_codec").is_(None),
                func.json_type(probe, "$.streams") == "array",
                or_(
                    func.json_extract(probe, "$.loudness").is_(None),
                    func.json_extract(probe, "$.waveform").is_(None),
                ),
            )
        )
        while True:
            generation = self._music_generation
            if generation != self._music_scan:
                self._music_cursor = ""
                self._music_ids.clear()
                self._music_scan = generation
            if not self._music_ids:
                if self._music_cursor is None:
                    return None
                ids = (
                    pending.with_entities(MediaArtifact.id)
                    .filter(MediaArtifact.id > self._music_cursor)
                    .order_by(MediaArtifact.id).limit(PROBE_BATCH_SIZE).all()
                )
                self._music_cursor = ids[-1][0] if len(ids) == PROBE_BATCH_SIZE else None
                self._music_ids.extend(row[0] for row in ids)
                if not ids:
                    return None
            # A listener may already have analyzed this track while it was buffered.
            artifact = pending.filter(MediaArtifact.id == self._music_ids[0]).first()
            self._music_ids.popleft()
            if artifact is not None:
                return artifact

    def _next(self, db) -> tuple[MediaArtifact, bool, bool] | None:  # noqa: ANN001
        """Return (artifact, probe_only, backfill), prioritizing opened items then codec readiness."""
        if background_work.busy() or sessions.video_encodes() > 0:
            return None
        artifacts = MediaArtifactService(db)
        while self._wanted:
            found = artifacts.artifact_for(self._wanted[0])
            if found is None or found[0].lifecycle != "available":
                self._wanted.popleft()
                continue
            artifact = found[0]
            probe = artifact.probe or {}
            expected = (
                f"{artifact.size}:{artifact.mtime_ns}"
                if artifact.size is not None and artifact.mtime_ns is not None else None
            )
            incomplete = "streams" not in probe and "error" not in probe
            stale = (
                expected is not None and probe.get("fingerprint") not in (None, expected)
                and probe.get(SCAN_FINGERPRINT_KEY) != expected
            )
            if "loudness" in probe and (stale or incomplete):
                return artifact, True, False
            self._wanted.popleft()
            if "loudness" not in probe or (
                not probe.get("video_codec") and not music_waveform.current_or_terminal(probe)
                and self._is_music(db, artifact.id)
            ):
                return artifact, False, False
        while True:
            while self._probe_ids:
                try:
                    artifact_id = self._probe_ids.popleft()
                except IndexError:  # after_import cleared it between the check and pop
                    continue
                unprobed = (
                    db.query(MediaArtifact)
                    .join(StorageRoot, StorageRoot.id == MediaArtifact.root_id)
                    .filter(
                        MediaArtifact.id == artifact_id, MediaArtifact.lifecycle == "available",
                        StorageRoot.enabled.is_(True), self._needs_probe(),
                    )
                    .one_or_none()
                )
                if unprobed is not None:
                    return unprobed, True, False
            generation = self._probe_generation
            # A disabled backfill has no reason to rescan the large JSON queue until an import
            # invalidates it. During its window, keep the safety scan that catches direct metadata
            # changes from callers other than the import hook.
            if self._probes_drained_generation == generation and not background_work.backfill_allowed():
                break
            ids = (
                db.query(MediaArtifact.id)
                .join(StorageRoot, StorageRoot.id == MediaArtifact.root_id)
                .filter(MediaArtifact.lifecycle == "available", StorageRoot.enabled.is_(True), self._needs_probe())
                .order_by(MediaArtifact.created_at.desc())
                .limit(PROBE_BATCH_SIZE)
                .all()
            )
            if not ids:
                if generation != self._probe_generation:
                    continue  # an import finished after this empty snapshot; query its files before loudness
                self._probes_drained_generation = generation
                break
            self._probe_ids.extend(artifact_id for artifact_id, in ids)
            if generation != self._probe_generation:  # an import finished while the query ran; prefer its newest files
                self._probe_ids.clear()
        scheduled = settings.background_backfill_start_hour is not None
        allowed = background_work.backfill_allowed()
        if not scheduled or allowed:
            music = self._next_music(db)
            if music is not None:
                return music, False, scheduled
        if not allowed:
            return None
        unmeasured = (
            db.query(MediaArtifact)
            .join(StorageRoot, StorageRoot.id == MediaArtifact.root_id)
            .filter(
                MediaArtifact.lifecycle == "available", StorageRoot.enabled.is_(True),
                func.json_extract(MediaArtifact.probe, "$.loudness").is_(None),
            )
            .order_by(MediaArtifact.created_at.desc())
            .first()
        )
        return (unmeasured, False, True) if unmeasured is not None else None

    def run_once(self) -> bool:
        """Warm one file. False when nothing is left (or when stopping)."""
        with SessionLocal() as db:
            selected = self._next(db)
            if selected is None:
                return False
            artifact, probe_only, backfill = selected
            artifact_id = artifact.id
        try:
            return self._probe(artifact_id) if probe_only else self._warm(artifact_id, backfill=backfill)
        except OperationalError:
            if probe_only:
                self._probe_ids.appendleft(artifact_id)
            else:
                self._music_ids.appendleft(artifact_id)
            raise  # a busy database or writer slot is transient: _loop retries it later
        except Exception as exc:  # noqa: BLE001 - stamp it so it leaves the head of the newest-first queue
            logger.warning("Probe warming failed for one file; skipping it: %.300s", repr(exc))
            with SessionLocal() as db:
                artifact = db.get(MediaArtifact, artifact_id)
                if artifact is not None:
                    with write_transaction(db, name="probe_warming"):
                        if probe_only:
                            fingerprint = (
                                f"{artifact.size}:{artifact.mtime_ns}"
                                if artifact.size is not None and artifact.mtime_ns is not None else None
                            )
                            probe = {
                                "fingerprint": fingerprint, "error": "probe_failed",
                                "loudness": {"error": "measure_failed"},
                            }
                            if self._is_music(db, artifact.id):
                                probe["waveform"] = music_waveform.record(fingerprint, None, error="probe_failed")
                            artifact.probe = probe
                        else:
                            probe = {**(artifact.probe or {}), "loudness": {"error": "measure_failed"}}
                            if self._is_music(db, artifact.id):
                                probe["waveform"] = music_waveform.record(probe.get("fingerprint"), None, error="measure_failed")
                            artifact.probe = probe
            return True

    def _probe(self, artifact_id: str) -> bool:
        """Cache codec facts only, so full-file loudness work cannot block library readiness."""
        with SessionLocal() as db:
            artifact = db.get(MediaArtifact, artifact_id)
            root = db.get(StorageRoot, artifact.root_id)
            try:
                path = artifact_file(root.path, artifact.relative_path)
            except FileNotFoundError:
                with write_transaction(db, name="probe_warming"):
                    artifact.probe = {"fingerprint": None, "error": "missing", "loudness": {"error": "missing"}}
                return True
            facts = MediaProbeService(db).cached_facts(artifact, path)
            if (pair := pair_from_facts(facts)) is not None:
                m2ts_irap_indexes.request(path, pair, artifact.id, explicit=False)
            probe = dict(artifact.probe or {})
            expected = (
                f"{artifact.size}:{artifact.mtime_ns}"
                if artifact.size is not None and artifact.mtime_ns is not None else None
            )
            # The live file may have been probed by playback before the scanner records its new
            # stat. Remember only which scanner fingerprint this cache was checked against: the
            # scanner-owned columns stay old so its next pass still detects and processes the change.
            if expected is not None and probe.get("fingerprint") != expected and probe.get(SCAN_FINGERPRINT_KEY) != expected:
                with write_transaction(db, name="probe_warming"):
                    db.refresh(artifact)
                    probe = dict(artifact.probe or {})
                    expected = (
                        f"{artifact.size}:{artifact.mtime_ns}"
                        if artifact.size is not None and artifact.mtime_ns is not None else None
                    )
                    if expected is not None and probe.get("fingerprint") != expected:
                        artifact.probe = {**probe, SCAN_FINGERPRINT_KEY: expected}
        return True

    def _warm(self, artifact_id: str, *, backfill: bool) -> bool:
        with SessionLocal() as db:
            artifact = db.get(MediaArtifact, artifact_id)
            root = db.get(StorageRoot, artifact.root_id)
            try:
                path = artifact_file(root.path, artifact.relative_path)
            except FileNotFoundError:
                # Marked so it is not picked again; a returning file gets a new fingerprint and is probed afresh.
                with write_transaction(db, name="probe_warming"):
                    probe = {"fingerprint": None, "error": "missing", "loudness": {"error": "missing"}}
                    if self._is_music(db, artifact.id):
                        probe["waveform"] = music_waveform.record(None, None, error="missing")
                    artifact.probe = probe
                return True
            facts = MediaProbeService(db).cached_facts(artifact, path)  # one ffprobe when stale
            fingerprint = (artifact.probe or {}).get("fingerprint")
            ffmpeg = media_tool(db, "ffmpeg")
            is_music = not facts.get("video_codec") and self._is_music(db, artifact.id)
        audios = [s for s in facts.get("streams") or [] if s.get("type") == "audio"]
        audio = next((s for s in audios if s.get("default")), audios[0] if audios else None)
        waveform: dict[str, Any] | None = None
        if facts.get("error") or audio is None:
            loudness: dict[str, Any] | None = {"error": facts.get("error") or "no_audio"}
            if is_music:
                waveform = music_waveform.record(fingerprint, None, error=loudness["error"])
        elif not ffmpeg:
            loudness = {"error": "ffmpeg_unavailable"}
            if is_music:
                waveform = music_waveform.record(fingerprint, None, error="ffmpeg_unavailable")
        elif is_music and ffmpeg not in _UNSUPPORTED_WAVEFORM_TOOLS and _waveform_eligible(facts):
            measured = measure_loudness_and_waveform(ffmpeg, path, audio["index"], stop=self._stop, backfill=backfill)
            if measured is None:
                return False
            loudness, peaks = measured
            if peaks is None:
                # Keep existing loudness behavior when a bundled ffmpeg lacks the waveform filter.
                if loudness.get("error") == "unsupported_filter":
                    loudness = measure_loudness(ffmpeg, path, audio["index"], stop=self._stop, backfill=backfill)
                    if loudness is None:
                        return False
                waveform = music_waveform.record(fingerprint, None, error="measure_failed")
            else:
                waveform = music_waveform.record(fingerprint, peaks)
        elif is_music:
            # Never hand a partial image to a listener.  The normal loudness
            # pass remains available for long or incompletely-probed tracks.
            loudness = measure_loudness(ffmpeg, path, audio["index"], stop=self._stop, backfill=backfill)
            if loudness is None:
                return False
            reason = "unsupported_filter" if ffmpeg in _UNSUPPORTED_WAVEFORM_TOOLS else "duration_unsupported"
            waveform = music_waveform.record(fingerprint, None, error=reason)
        else:
            loudness = measure_loudness(ffmpeg, path, audio["index"], stop=self._stop, backfill=backfill)
            if loudness is None:
                return False  # stopping: measured again after the restart
        with SessionLocal() as db:
            artifact = db.get(MediaArtifact, artifact_id)
            probe = dict(artifact.probe or {}) if artifact else {}
            if artifact is None or probe.get("fingerprint") != fingerprint:
                return True  # the file changed while measuring; its new version is measured next
            with write_transaction(db, name="probe_warming"):
                # A waveform-only upgrade must not discard an existing successful level.
                if waveform is not None and isinstance(probe.get("loudness"), dict) and "i" in probe["loudness"]:
                    loudness = probe["loudness"]
                artifact.probe = {**probe, "loudness": loudness, **({"waveform": waveform} if waveform is not None else {})}
        return True


probe_warming = ProbeWarming()
