"""Local library playback options, remux/transcode HLS sessions and their playback decisions."""
from __future__ import annotations

import time
from typing import Any, Literal, Mapping

from fastapi import Body, Depends, FastAPI, HTTPException, Query, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.db import get_db
from app.media_schemas import AudioTrack, PlaybackSessionRequest, SubtitleTrack
from app.models import AppSettings, LibraryItem, Transcript, User
from app.routers import playback_item_or_404, visible_item_or_404
from app.schemas import NormalizedChapterResponse
from app.security import get_current_user
from app.services import activity, profanity, screen_time, subtitle_tracks
from app.services.chapters import normalize_chapters
from app.services.hwaccel import hwaccel
from app.services.jellyfin_hls import plan_for
from app.services.library import LibraryService
from app.services.local_playback_sessions import ConversionError, PlaybackSession, SessionCapError, SupersededError, sessions
from app.services.media_artifacts import MediaArtifactService
from app.services.media_probe import MediaProbeService, loudness_gain_db, media_tool
from app.services.media_response import MediaFileResponse, pinned_media_file_response
from app.services.playback_decision import MODERN_RUNGS, RUNGS, ClientCaps, Limits, caps_from_browser_profiles, decide, hdr_preservation_range, video_range
from app.services.playback_resources import Admission, playback_resources
from app.services.playback_log import log_playback
from app.services.probe_warming import probe_warming
from app.services.storage_roots import StorageRootService
from app.services.transcripts import TranscriptService, language_name
from app.services.user_settings import playback_ceiling

# Fixed text: an OSError raised mid-probe can name a server path.
MEDIA_UNAVAILABLE = "Media file is not available."
MAX_PROFILES = 32


class MediaFacts(BaseModel):
    container: str
    video_codec: str | None = None
    audio_codec: str | None = None
    width: int | None = None
    height: int | None = None
    duration: float | None = None
    audio_tracks: int = 0
    subtitles: list[str] = []
    chapters: list[NormalizedChapterResponse] = Field(default_factory=list)


class LocalPlaybackResponse(BaseModel):
    mode: Literal["direct", "remux", "transcode", "unavailable"]
    resolved_item_id: str
    reason: str | None = None
    facts: MediaFacts | None = None
    audio_tracks: list[AudioTrack] = []
    quality_heights: list[int] = []  # the Quality menu's ladder rungs below the source height
    loudness_gain_db: float | None = None  # applied client-side by audioGraph.ts; None = not analysed
    free_video_slots: int = 0  # max_playback_sessions - video_encodes(), never negative
    video_codec: str | None = None  # actual output codec (source codec for copied video)
    video_range: str | None = None  # actual output range (source range for copied video)


class PlaybackTracksResponse(BaseModel):
    embedded_tracks_known: bool
    audio_tracks: list[AudioTrack]
    subtitle_tracks: list[SubtitleTrack]


class PlaybackSessionResponse(BaseModel):
    session_id: str
    mode: Literal["remux", "transcode"]
    playback_url: str
    start: float = 0
    kind: Literal["remux", "audio", "video_sw", "video_hw"] = "remux"  # labels time to first frame
    video_codec: str | None = None  # actual output codec (source codec for copied video)
    video_range: str | None = None  # actual output range (source range for copied video)


def browser_caps(profiles: str | None) -> ClientCaps:
    return caps_from_browser_profiles((profiles or "").split(",")[:MAX_PROFILES])


def session_cap(record: AppSettings | None) -> int:
    """Concurrent video encodes the admin allows (AppSettings.max_playback_sessions, default 2)."""
    return record.max_playback_sessions if record and record.max_playback_sessions else 2


def audio_tracks(facts: dict[str, Any]) -> list[AudioTrack]:
    audios = [s for s in facts.get("streams") or [] if s.get("type") == "audio"]
    default = next((s["index"] for s in audios if s.get("default")), audios[0]["index"] if audios else None)
    tracks = []
    for number, stream in enumerate(audios, 1):
        code = stream.get("language")
        language = language_name(code) or (code or "").upper()
        title = stream.get("title")
        name = title or language or f"Track {number}"
        details = [name]
        if title and language and language.casefold() not in title.casefold():
            details.append(language)
        details.extend(filter(None, [stream.get("channel_layout"), (stream.get("codec") or "").upper()]))
        tracks.append(AudioTrack(
            index=stream["index"], language=code, codec=stream.get("codec"),
            channels=stream.get("channels"), default=stream["index"] == default,
            label=" · ".join(details),
        ))
    return tracks


def quality_heights(facts: dict[str, Any], ceiling: int | None, *, modern: bool = False) -> list[int]:
    """The Quality menu's rungs below the source (the menu adds Original)."""
    height = facts.get("height") or 0
    rungs = MODERN_RUNGS if modern else RUNGS
    return [rung for rung in sorted(rungs, reverse=True) if rung < height and (ceiling is None or rung <= ceiling)]


def playback_limits(
    db: Session, user_id: str, facts: dict[str, Any], max_height: int | None = None,
    max_bitrate: int | None = None, *, caps: ClientCaps | None = None,
) -> Limits:
    """The member ceiling and chosen quality/bitrate, plus whether Dolby Vision profile 5 can be reshaped here."""
    heights = [h for h in (playback_ceiling(db, user_id), max_height) if h]
    dv5 = any(s.get("dv_profile") == 5 for s in facts.get("streams") or [])
    wants_modern = caps is not None and bool({"hevc", "av1"} & set(caps.transcode_video))
    hdr_range = hdr_preservation_range(caps, facts) if caps is not None else None
    encode_ranges: Mapping[str, frozenset[str]] = {}
    if dv5 or wants_modern:  # baseline H.264-only/direct clients never wait for a capability probe
        record = db.get(AppSettings, 1)
        ffmpeg, mode = media_tool(db, "ffmpeg"), record.hwaccel if record else "auto"
        encode_codecs = hwaccel.output_codecs(ffmpeg, mode) if wants_modern else ("h264",)
        if hdr_range is not None:
            encode_ranges = hwaccel.output_ranges(ffmpeg, mode, media_tool(db, "ffprobe"), video_range=hdr_range)
        if dv5:
            dv5 = hwaccel.choice(ffmpeg, mode)[1] in {"opencl", "cuda"}
    else:
        encode_codecs = ("h264",)
    return Limits(max_height=min(heights) if heights else None, max_bitrate=max_bitrate, dv5_reshape=dv5, encode_codecs=encode_codecs, encode_ranges=encode_ranges)


def actual_video_codec(decision: Any, facts: dict[str, Any]) -> str | None:
    if decision.video == "encode":
        return decision.video_codec
    video = next((stream for stream in facts.get("streams") or [] if stream.get("index") == decision.video_index), None)
    return video.get("codec") if video else None


def actual_video_range(decision: Any, facts: dict[str, Any]) -> str | None:
    if decision.video == "encode":
        return decision.video_range
    video = next((stream for stream in facts.get("streams") or [] if stream.get("index") == decision.video_index), None)
    return video_range(video) if video else None


def advisory_bandwidth_budget(db: Session, user_id: str, max_height: int | None, bandwidth_bps: int | None) -> int | None:
    """Use the browser's transient link estimate only for an untouched automatic start."""
    if bandwidth_bps is None or max_height is not None or playback_ceiling(db, user_id) is not None:
        return None
    return bandwidth_bps


def _version(db: Session, user: User, item: LibraryItem, version_id: str | None) -> LibraryItem:
    """The item itself, or a visible sibling version of the same Media title."""
    if not version_id or version_id == item.id:
        return item
    other = visible_item_or_404(db, version_id, user)
    if item.title_id is None or other.title_id != item.title_id or other.extra_type is not None:
        raise HTTPException(status_code=404, detail="Library item not found")
    return other


def _playback_device(db: Session, request: Request) -> str:
    """Use the credential-bound device only while household reservations apply."""
    if playback_resources.enabled(db):
        from app.services.resource_policy import playback_device
        return playback_device(request)
    return getattr(request.state, "connected_app_id", None) or "web"


def get_local_playback(item_id: str, request: Request, profiles: str | None = Query(None, max_length=2048), bandwidth_bps: int | None = Query(None, ge=100_000, le=1_000_000_000), current_user: User = Depends(get_current_user), db: Session = Depends(get_db, scope="function"), *, exact: bool = False) -> LocalPlaybackResponse:
    item = playback_item_or_404(db, item_id, current_user, exact=exact)
    screen_time.enforce(db, current_user, fresh=True)  # the web player asks this before every start, direct play too
    try:
        facts = MediaProbeService(db).facts(item)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=MEDIA_UNAVAILABLE) from exc
    if facts.get("error"):
        return LocalPlaybackResponse(mode="unavailable", resolved_item_id=item.id, reason=facts["error"])
    if "loudness" not in facts:
        probe_warming.prioritize(item.id)  # someone is about to watch it: measure it next
    caps = browser_caps(profiles)
    limits = playback_limits(db, current_user.id, facts, max_bitrate=advisory_bandwidth_budget(db, current_user.id, None, bandwidth_bps), caps=caps)
    decision = decide(caps, facts, limits)
    if playback_resources.enabled(db):
        device = _playback_device(db, request)
        decision = playback_resources.preview(
            db, current_user, request, item.id, device, facts, caps,
            max_height=limits.max_height, max_bitrate=limits.max_bitrate,
            dv5_reshape=limits.dv5_reshape, encode_codecs=limits.encode_codecs, encode_ranges=limits.encode_ranges,
            logical_id=(f"web:{item.id}", "direct"),
        ).decision
    chapters = facts.get("chapters")
    if not chapters:
        metadata = item.metadata_json if isinstance(item.metadata_json, dict) else {}
        chapters = normalize_chapters(
            provider_chapters=metadata.get("chapters"), description=metadata.get("description"),
            duration=facts.get("duration") or item.duration,
        )["chapters"]
    return LocalPlaybackResponse(
        mode=decision.mode, resolved_item_id=item.id, reason=",".join(decision.reasons) or None,
        facts=MediaFacts(**{**facts, "chapters": chapters}),
        audio_tracks=audio_tracks(facts), quality_heights=quality_heights(facts, limits.max_height, modern=bool({"hevc", "av1"} & set(caps.transcode_video) & set(limits.encode_codecs))),
        loudness_gain_db=loudness_gain_db(facts.get("loudness")),
        free_video_slots=max(0, session_cap(db.get(AppSettings, 1)) - sessions.video_encodes()),
        video_codec=actual_video_codec(decision, facts), video_range=actual_video_range(decision, facts),
    )


def open_session(
    db: Session, user: User, item: LibraryItem, *, caps: ClientCaps, request: PlaybackSessionRequest | None = None, start: float = 0,
    device: str = "web", play_session_id: str | None = None, max_bitrate: int | None = None, bandwidth_bps: int | None = None, audio_gain_db: float | None = None,
    seekable: bool = False, exact: bool = False, http_request: Request | None = None, encode_codecs: tuple[str, ...] | None = None,
    encode_ranges: Mapping[str, frozenset[str]] | None = None, prune_history: bool = False,
) -> PlaybackSession:
    """Start or reuse the conversion of one visible item (web route and Jellyfin master.m3u8). Closes ``db`` before waiting.

    ``seekable`` (Jellyfin clients) lists the whole file's timeline and starts ffmpeg at ``start``, as Jellyfin does; a
    copy whose keyframes are not known in time keeps the growing playlist, from 0."""
    request = request or PlaybackSessionRequest()
    item = _version(db, user, item, request.version_id)
    try:
        item = LibraryService(db).playback_item(item, user, exact=exact)
    except (FileNotFoundError, OSError) as exc:
        raise HTTPException(status_code=404, detail=MEDIA_UNAVAILABLE) from exc
    activity.guard(user.id, item.id, device)  # the owner stopped this: no new conversion for 120 s
    screen_time.enforce(db, user, fresh=True)  # viewing hours and the daily limit (web and Jellyfin master.m3u8)
    try:
        facts = MediaProbeService(db).facts(item)
        source, _root = MediaArtifactService(db).locate(item)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=MEDIA_UNAVAILABLE) from exc
    if facts.get("error"):
        raise HTTPException(status_code=409, detail="This file has no playable audio or video.")
    subtitle = request.subtitle or ""
    subtitle_index = int(subtitle[2:]) if subtitle.startswith("i:") else None  # text tracks are sidecars, never burned in
    effective_bitrate = max_bitrate if max_bitrate is not None else advisory_bandwidth_budget(db, user.id, request.max_height, bandwidth_bps)
    limits = playback_limits(db, user.id, facts, request.max_height, effective_bitrate, caps=caps)
    if encode_codecs is not None:
        limits = Limits(
            max_height=limits.max_height, max_bitrate=limits.max_bitrate, dv5_reshape=limits.dv5_reshape,
            require_known_bitrate=limits.require_known_bitrate, force_audio_encode=limits.force_audio_encode,
            encode_codecs=encode_codecs, encode_ranges=encode_ranges if encode_ranges is not None else limits.encode_ranges,
        )
    decision = decide(caps, facts, limits, request.audio_index, subtitle_index)
    admission: Admission | None = None
    if http_request is not None and playback_resources.enabled(db):
        admission = playback_resources.admit(
            db, user, http_request, item.id, device, play_session_id or f"web:{item.id}", facts, caps,
            max_height=limits.max_height, max_bitrate=limits.max_bitrate,
            dv5_reshape=limits.dv5_reshape, encode_codecs=limits.encode_codecs, encode_ranges=limits.encode_ranges,
            audio_index=request.audio_index, subtitle_index=subtitle_index,
        )
        decision = admission.decision
    if decision.mode == "direct":
        playback_resources.restore(admission)
        raise HTTPException(status_code=409, detail="This file does not need conversion.")
    if decision.mode == "unavailable":
        playback_resources.restore(admission)
        raise HTTPException(status_code=409, detail="This file cannot be converted for playback on this server.")
    ffmpeg = media_tool(db, "ffmpeg")
    if not ffmpeg:
        playback_resources.restore(admission)
        raise HTTPException(status_code=503, detail="ffmpeg is not available on this server.")
    ffprobe = media_tool(db, "ffprobe")
    record = db.get(AppSettings, 1)
    cap = session_cap(record)
    hwaccel_mode = record.hwaccel if record else "auto"
    min_free = (record.min_free_disk_mb if record else 0) * 1024 * 1024
    cache_cap = (record.transcode_cache_gb if record else 10) * 1024**3
    user_id, item_id = user.id, item.id
    db.close()  # the manifest wait below must not hold a database session
    started = time.monotonic()
    plan = plan_for(decision.video, ffprobe, source, facts, decision.video_index, start) if seekable else None
    try:
        session = sessions.start(
            user_id=user_id, item_id=item_id, ffmpeg=ffmpeg, source=source, facts=facts, decision=decision, cap=cap,
            start=0 if seekable else start, plan=plan, resume=start if plan else 0,
            device=device, play_session_id=play_session_id, hwaccel_mode=hwaccel_mode, min_free_bytes=min_free,
            cache_cap_bytes=cache_cap, audio_gain_db=audio_gain_db, ffprobe=ffprobe if seekable or decision.video == "encode" else None, resource_admission=admission,
            prune_history=prune_history and not seekable,
        )
    except SupersededError as exc:  # the member's newer request owns the device slot; this caller already moved on
        playback_resources.restore(admission)
        log_playback("local_playback.start", "superseded", item=item_id, mode=decision.mode, duration_ms=round((time.monotonic() - started) * 1000))
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except (SessionCapError, ConversionError) as exc:
        playback_resources.restore(admission)
        log_playback("local_playback.start", "busy" if isinstance(exc, SessionCapError) else "failed", item=item_id, mode=decision.mode, duration_ms=round((time.monotonic() - started) * 1000), error=f'"{exc}"')
        raise HTTPException(status_code=429 if isinstance(exc, SessionCapError) else 502, detail=str(exc)) from exc
    # A same-rendition seek can reuse this session or replace its predecessor.
    # In both cases its cleanup must own the admission token just committed.
    session.resource_admission = admission
    playback_resources.commit(admission)
    log_playback("local_playback.start", "started", playback=session.id[:8], item=item_id, mode=session.mode, kind=session.kind, duration_ms=round((time.monotonic() - started) * 1000))
    return session


def start_playback_session(
    item_id: str, request: Request, payload: PlaybackSessionRequest | None = Body(None), start: float = Query(0, ge=0, le=86400 * 7), bandwidth_bps: int | None = Query(None, ge=100_000, le=1_000_000_000),
    profiles: str | None = Query(None, max_length=2048), exact: bool = False, prune_history: bool = False, current_user: User = Depends(get_current_user), db: Session = Depends(get_db, scope="function"),
) -> PlaybackSessionResponse:
    item = visible_item_or_404(db, item_id, current_user)
    device = _playback_device(db, request)
    session = open_session(db, current_user, item, caps=browser_caps(profiles), request=payload, start=start, device=device, bandwidth_bps=bandwidth_bps, exact=exact, http_request=request, prune_history=prune_history)
    video = session.info.get("video") or {}
    return PlaybackSessionResponse(session_id=session.id, mode=session.mode, playback_url=f"/api/playback-sessions/{session.id}/index.m3u8", start=session.media_start, kind=session.kind, video_codec=video.get("to"), video_range=video.get("range"))


def get_playback_session_file(session_id: str, name: str, current_user: User = Depends(get_current_user), db: Session = Depends(get_db, scope="function")) -> MediaFileResponse:
    session = sessions.get(session_id, current_user.id)
    if session is None:
        raise HTTPException(status_code=404, detail="Playback session not found")
    playback_resources.touch(session.resource_admission)
    # Every file (not just the manifest) re-checks access: one indexed lookup.
    if LibraryService(db).get_item(session.item_id, current_user) is None:
        sessions.stop(session_id)  # access was revoked since the session started
        raise HTTPException(status_code=404, detail="Playback session not found")
    screen_time.enforce(db, current_user)
    if name.endswith(".m3u8"):  # read whole: ffmpeg renames a new one over it, so a stat then open could mix two files
        path = sessions.file(session, name)
        if path is None:
            raise HTTPException(status_code=404, detail="Playback segment not found")
        return Response(path.read_bytes(), media_type="application/vnd.apple.mpegurl", headers={"Cache-Control": "no-store"})
    if name == "init.mp4":  # small, and a restart may rewrite it: read it whole, never stat-then-open
        path = sessions.file(session, name)
        if path is None:
            raise HTTPException(status_code=404, detail="Playback segment not found")
        return Response(path.read_bytes(), media_type="video/mp4", headers={"Cache-Control": "no-store"})
    response = pinned_media_file_response(
        lambda: sessions.file(session, name), session.seek_lock,
        media_type="video/mp4", headers={"Cache-Control": "private, max-age=600"},
    )
    if response is None:
        raise HTTPException(status_code=404, detail="Playback segment not found")
    return response


def stop_playback_session(session_id: str, current_user: User = Depends(get_current_user)) -> None:
    if sessions.stop(session_id, current_user.id):
        log_playback("local_playback.stop", "stopped", playback=session_id[:8])


def list_subtitle_tracks(item_id: str, current_user: User = Depends(get_current_user), db: Session = Depends(get_db, scope="function"), *, exact: bool = False) -> list[SubtitleTrack]:
    item = playback_item_or_404(db, item_id, current_user, exact=exact)
    try:
        facts = MediaProbeService(db).facts(item)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=MEDIA_UNAVAILABLE) from exc
    tracks = _subtitle_tracks(db, item, facts)
    if exact:
        for track in tracks:
            if track.url:
                track.url += "?exact=true"
    return tracks


def _subtitle_tracks(db: Session, item: LibraryItem, facts: dict[str, Any]) -> list[SubtitleTrack]:
    return subtitle_tracks.list_tracks(facts, item) + TranscriptService(db).subtitle_tracks(item.id)  # t: tracks append


def get_playback_tracks(item_id: str, current_user: User = Depends(get_current_user), db: Session = Depends(get_db, scope="function")) -> PlaybackTracksResponse:
    """Inspect the exact visible file without playback admission or recovery to another version."""
    item = visible_item_or_404(db, item_id, current_user)
    source = MediaArtifactService(db).artifact_for(item.id)
    if source is None or not StorageRootService(db).is_online(source[1]):
        raise HTTPException(status_code=404, detail=MEDIA_UNAVAILABLE)
    try:
        facts = MediaProbeService(db).facts(item)
    except OSError as exc:
        raise HTTPException(status_code=404, detail=MEDIA_UNAVAILABLE) from exc
    return PlaybackTracksResponse(
        embedded_tracks_known=isinstance(facts.get("streams"), list) and not facts.get("error"),
        audio_tracks=audio_tracks(facts),
        subtitle_tracks=_subtitle_tracks(db, item, facts),
    )


def get_subtitle_vtt(item_id: str, track_id: str, current_user: User = Depends(get_current_user), db: Session = Depends(get_db, scope="function"), *, exact: bool = False) -> Response:
    item = playback_item_or_404(db, item_id, current_user, exact=exact)
    word_filter = profanity.member_filter(db, current_user)  # read before db.close(); driven by the pref, never the URL
    if track_id.startswith("t:"):
        transcript = db.get(Transcript, track_id[2:])
        if transcript is None or transcript.library_item_id != item.id:
            raise HTTPException(status_code=404, detail="Subtitle track not found")
        body = TranscriptService(db).render_transcript(transcript.id, "vtt")
        body = profanity.mask_vtt(body, word_filter) if word_filter is not None else body
        return Response(body, media_type="text/vtt; charset=utf-8", headers={"Cache-Control": "private, no-cache"})
    entries = subtitle_tracks.sidecars(item)  # read before a probe commit expires the row
    artifacts = MediaArtifactService(db)
    try:
        facts = MediaProbeService(db).facts(item)
        source, root = artifacts.locate(item)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=MEDIA_UNAVAILABLE) from exc
    artifact, _ = artifacts.artifact_for(item.id)
    artifact_id, fingerprint = artifact.id, (artifact.probe or {}).get("fingerprint") or "unknown"
    ffmpeg = media_tool(db, "ffmpeg")
    if not ffmpeg:
        raise HTTPException(status_code=503, detail="ffmpeg is not available on this server.")
    db.close()  # extracting an embedded track can read the whole file
    try:
        body = subtitle_tracks.vtt_body(track_id, facts=facts, sidecar_entries=entries, source=source, root=root, artifact_id=artifact_id, fingerprint=fingerprint, ffmpeg=ffmpeg)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail="Subtitle track not found") from exc
    except subtitle_tracks.SubtitleError as exc:
        raise HTTPException(status_code=502, detail="This subtitle track could not be converted.") from exc
    if word_filter is not None:
        body = profanity.mask_vtt(body, word_filter)
    return Response(body, media_type="text/vtt; charset=utf-8", headers={"Cache-Control": "private, no-cache"})


def register(app: FastAPI) -> None:
    app.get("/api/library/{item_id}/playback-options", response_model=LocalPlaybackResponse)(get_local_playback)
    app.get("/api/library/{item_id}/playback-tracks", response_model=PlaybackTracksResponse)(get_playback_tracks)
    app.post("/api/library/{item_id}/playback-sessions", response_model=PlaybackSessionResponse, status_code=201)(start_playback_session)
    app.get("/api/playback-sessions/{session_id}/{name}")(get_playback_session_file)
    app.delete("/api/playback-sessions/{session_id}", status_code=204)(stop_playback_session)
    app.get("/api/library/{item_id}/subtitle-tracks", response_model=list[SubtitleTrack])(list_subtitle_tracks)
    app.get("/api/library/{item_id}/subtitle-tracks/{track_id}.vtt")(get_subtitle_vtt)
