import { type CSSProperties, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Ellipsis, Shuffle, ChevronRight, AudioLines, Mic2, ArrowDownToLine, ChevronDown, ChevronUp, ListMusic, Maximize2, Minimize2, Pause, Play, Repeat, SkipBack, SkipForward, Speaker, Volume2, X } from '../../luminaIcons';

import { castMusic, discoverSonos, getMusicCastStatus, getMusicLyrics, getMusicQueue } from '../../api';
import { useMusicWaveform } from './musicWaveform';
import { Menu } from '../../ui';
import { Artwork } from '../../Artwork';
import { formatDuration } from '../../utils';
import { useMediaQuery } from '../gallery/WallGrid';
import { musicOutput } from './musicOutput';
import { MusicVideoRail } from './MusicExtras';
import { MusicMixButton } from './MusicMix';
import { useMusicRework } from './useMusicRework';
import { captureCastLifecycle, sendMusicCastControl, musicCast, handleMusicCastStatusError, restoreMusicCast, setMusicCast, stopMusicCast, updateMusicCastStatus, useMusicCast, type MusicCastSession } from './musicCastControls';
import { enableOfflineShell, offlineTrack, saveOfflineTrack } from './musicOffline';
import { TrackFavorite } from './TrackFavorite';
import { canShuffleUpcomingMusic, shuffleUpcomingMusic, generation, acknowledgeMusicBrowserOutput, applyMusicSharedSnapshot, cancelMusicContinuation, closeMusic, currentMusicSampleRate, keepDeviceMusicSession, normalizeMusic, pauseMusic, playMusicQueue, reorderMusic, undoMusicMove, repeatMusic, resumeMusicFromCast, seekMusic, setMusicCrossfade, setMusicOwner, refreshMusicSharedSession, removeUpcomingMusicRecommendations, setMusicContinuation, setMusicSleepTimer, setMusicUnavailablePolicy, setMusicVolume, stepMusic, streamMusicCurrent, toggleMusic, useMusicSession, useServerMusicSession } from './musicPlayerSession';
import type { MusicLyrics, MusicTrack, SonosSpeaker } from './musicTypes';
import type { MusicSharedSnapshot } from './musicSharedSession';
import './player.css';

type RoomTab = 'listening' | 'queue' | 'output' | 'options';
type OfflineScope = 'track' | 'album' | 'queue';
const MAX_TRANSFER = 100;
const distinct = (tracks: MusicTrack[]) => [...new Map(tracks.map((track) => [track.id, track])).values()];
const problem = (error: unknown, fallback: string) => error instanceof Error && error.message ? error.message : fallback;
const dismissalKey = (owner: string) => `lumina:music:dismissed:${owner}`;
function wasDismissed(owner: string): boolean {
  try { return localStorage.getItem(dismissalKey(owner)) === 'true'; }
  catch { return false; }
}

export interface MusicPlayerProps { owner: string; hidden?: boolean; navigationVisible?: boolean; onWatchVideo: (url: string, itemId?: string) => void; onOpenAlbum?: (id: string) => void; onOpenPlaylists?: () => void }

/** The room's choices use Lumina's keyboard-accessible, top-layer menu. */
function MusicChoice({ label, value, displayValue, options, disabled, onChange }: { label: string; value: string; displayValue?: string; options: readonly { value: string; label: string }[]; disabled?: boolean; onChange: (value: string) => void }) {
  return <div className="music-choice"><span>{label}</span><Menu label={label} items={options.map((option) => ({ kind: 'radio', label: option.label, checked: option.value === value, onSelect: () => onChange(option.value) }))} trigger={(props) => <button {...props} aria-label={label} className="g-button music-choice-trigger" disabled={disabled} type="button">{displayValue ?? options.find((option) => option.value === value)?.label ?? value}<ChevronDown aria-hidden="true" /></button>} /></div>;
}

export function MusicPlayer({ owner, hidden = false, navigationVisible = true, onWatchVideo, onOpenAlbum, onOpenPlaylists }: MusicPlayerProps) {
  const mixEnabled = useMusicRework(owner);
  const session = useMusicSession();
  const cast = useMusicCast();
  const { queue, playback } = session;
  const activeCast = cast?.owner === owner ? cast : null;
  const index = activeCast?.index ?? playback.index;
  const track = session.owner === owner ? queue[index] : undefined;
  const position = activeCast?.position ?? playback.position;
  const duration = activeCast?.duration || playback.duration;
  const playing = activeCast?.playing ?? playback.playing;
  const active = playing || playback.loading;
  const [room, setRoom] = useState<RoomTab | null>(null);
  const [lyrics, setLyrics] = useState<MusicLyrics | null>(null);
  const [lyricsAttempt, setLyricsAttempt] = useState(0);
  const retryLyrics = useRef(false);
  const [message, setMessage] = useState<string | null>(null);
  const [savedIds, setSavedIds] = useState<Set<string>>(new Set());
  const [offlineProgress, setOfflineProgress] = useState<{ scope: OfflineScope; done: number; total: number; preparing: boolean } | null>(null);
  const [speakers, setSpeakers] = useState<SonosSpeaker[] | null>(null);
  const [transferring, setTransferring] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [compatibility, setCompatibility] = useState(false);
  const [dismissed, setDismissed] = useState(() => wasDismissed(owner));
  const [expanded, setExpanded] = useState(active);
  const dialog = useRef<HTMLDialogElement>(null);
  const dock = useRef<HTMLElement>(null);
  const mini = useRef<HTMLElement>(null);
  const focusAfter = useRef<'dock' | 'mini' | null>(null);
  const download = useRef<AbortController | null>(null);
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const phone = useMediaQuery('(max-width: 599px)');
  const lyricCues = Array.isArray(lyrics?.cues) ? lyrics.cues : [];
  const hasLyrics = Boolean(lyrics?.plain?.trim() || lyricCues.length);
  const activeCue = lyricCues.reduce((current, cue, cueIndex) => cue.start <= position ? cueIndex : current, -1);
  const wasActive = useRef(false);

  useEffect(() => {
    download.current?.abort(); setOfflineProgress(null); setMessage(null); setLyrics(null); setSavedIds(new Set()); setRoom(null); setDismissed(wasDismissed(owner)); setExpanded(active); focusAfter.current = null;
    let current = true;
    void (async () => {
      if (cast && cast.owner !== owner) await stopMusicCast().catch(() => undefined);
      if (!current) return;
      setMusicOwner(owner);
      await restoreMusicCast(owner);
    })();
    return () => { current = false; download.current?.abort(); };
  }, [owner]);

  useEffect(() => { const element = dialog.current; if (room && element && !element.open) element.showModal(); else if (!room && element?.open) element.close(); }, [room]);

  useEffect(() => {
    if (active && !wasActive.current) {
      rememberDismissal(false); setExpanded(true);
    }
    if (!active && wasActive.current) setExpanded(false);
    wasActive.current = active;
  }, [active]);

  const visible = !dismissed && (active || Boolean(session.sharedConflict) || (!hidden && (Boolean(track) || session.sharedEntries.length > 0)));
  const dockVisible = visible && (expanded || !track || Boolean(session.sharedConflict));
  const miniVisible = visible && !dockVisible && Boolean(track);

  useEffect(() => {
    const target = focusAfter.current === 'dock' ? dock.current?.querySelector<HTMLButtonElement>('.music-play-toggle')
      : focusAfter.current === 'mini' ? mini.current?.querySelector<HTMLButtonElement>('.music-play-toggle') : null;
    if (target && !target.disabled) { target.focus(); focusAfter.current = null; }
  }, [dockVisible, miniVisible, playback.loading, playing]);

  useEffect(() => {
    const element = dock.current, root = document.documentElement;
    if (!element) { root.style.removeProperty('--music-dock-height'); return; }
    const measure = () => root.style.setProperty('--music-dock-height', `${Math.ceil(window.innerHeight - element.getBoundingClientRect().top)}px`);
    measure(); const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(element); window.addEventListener('resize', measure);
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure); root.style.removeProperty('--music-dock-height'); };
  }, [dockVisible, phone, track?.id, navigationVisible]);

  useEffect(() => {
    setMessage(null); setLyrics(null);
    if (!track) return;
    let current = true, timer: ReturnType<typeof setTimeout> | undefined, polls = 0;
    let retry = retryLyrics.current; retryLyrics.current = false;
    void offlineTrack(owner, track.id).then((cached) => { if (!current) return; if (cached) setSavedIds((ids) => new Set(ids).add(track.id)); if (cached?.lyrics) setLyrics(cached.lyrics); }).catch(() => undefined);
    const load = () => { const request = retry ? getMusicLyrics(track.id, true) : getMusicLyrics(track.id); retry = false; void request.then((value) => { if (!current) return; setLyrics(value); if (value.refreshing && polls++ < 12) timer = setTimeout(load, 5000); }, async () => {
      const cached = await offlineTrack(owner, track.id).catch(() => undefined);
      if (current) setLyrics(cached?.lyrics ?? { plain: null, cues: [], source: null, instrumental: false, error: 'Lyrics are unavailable. Try again when the server is reachable.' });
    }); };
    load(); return () => { current = false; clearTimeout(timer); };
  }, [owner, track?.id, lyricsAttempt]);

  useEffect(() => {
    if (!lyrics?.retry_after_seconds) return;
    const timer = setTimeout(() => setLyrics((current) => current ? { ...current, retry_after_seconds: 0 } : current), lyrics.retry_after_seconds * 1000);
    return () => clearTimeout(timer);
  }, [lyrics?.retry_after_seconds, track?.id]);

  useEffect(() => { if (room === 'listening' && activeCue >= 0) dialog.current?.querySelector(`[data-cue="${activeCue}"]`)?.scrollIntoView?.({ block: 'center', behavior: reducedMotion ? 'instant' : 'smooth' }); }, [activeCue, room, reducedMotion]);

  useEffect(() => {
    if (!activeCast) return;
    let current = true;
    const poll = () => void getMusicCastStatus(activeCast.ticket).then((raw) => {
      if (!current) return;
      updateMusicCastStatus(activeCast.ticket, raw);
    }, (error) => { if (current && !handleMusicCastStatusError(activeCast.ticket, error)) setMessage('Sonos is not responding. Refresh the output or return playback to this browser.'); });
    poll(); const timer = window.setInterval(poll, 5000); return () => { current = false; window.clearInterval(timer); };
  }, [activeCast?.ticket, queue.length]);

  function report(error: unknown) { setMessage(problem(error, 'Playback could not continue.')); }
  async function castControl(action: 'play' | 'pause' | 'next' | 'previous' | 'seek', value?: number) {
    if (activeCast) await sendMusicCastControl(activeCast, action, value);
    else if (action === 'play') await toggleMusic(); else if (action === 'pause') pauseMusic(); else if (action === 'next') await stepMusic(1); else if (action === 'previous') await stepMusic(-1); else if (value !== undefined) await seekMusic(value);
  }

  useEffect(() => {
    if (!track || (!playing && !activeCast) || !('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    const media = navigator.mediaSession, metadata = new MediaMetadata({ title: track.title, artist: track.artist, album: track.album, artwork: track.artwork_url ? [{ src: new URL(track.artwork_url, window.location.origin).href }] : [] });
    media.metadata = metadata; media.playbackState = playing ? 'playing' : 'paused';
    const actions: Array<[MediaSessionAction, MediaSessionActionHandler]> = [['play', () => { void castControl('play').catch(report); }], ['pause', () => { void castControl('pause').catch(report); }], ['nexttrack', () => { void castControl('next').catch(report); }], ['previoustrack', () => { void castControl('previous').catch(report); }], ['seekto', (details) => { if (details.seekTime !== undefined) void castControl('seek', details.seekTime).catch(report); }]];
    for (const [action, handler] of actions) { try { media.setActionHandler(action, handler); } catch { /* unsupported */ } }
    return () => { if (media.metadata !== metadata) return; media.metadata = null; media.playbackState = 'none'; try { media.setPositionState(); } catch { /* unsupported */ } for (const [action] of actions) { try { media.setActionHandler(action, null); } catch { /* unsupported */ } } };
  }, [track?.id, playing, activeCast?.ticket, activeCast?.index]);
  useEffect(() => { if (playing && duration && 'mediaSession' in navigator) try { navigator.mediaSession.setPositionState({ duration, position: Math.min(duration, position), playbackRate: 1 }); } catch { /* unsupported */ } }, [position, duration, playing]);

  async function discover() { setDiscovering(true); setMessage(null); try { setSpeakers(await discoverSonos()); } catch (error) { report(error); } finally { setDiscovering(false); } }
  const baseIndex = Math.max(0, index);
  async function castTo(speaker: SonosSpeaker) {
    cancelMusicContinuation();
    const subset = queue.slice(baseIndex, baseIndex + MAX_TRANSFER);
    if (!subset.length) { setMessage('There are no tracks available to send to this speaker.'); return; }
    setDiscovering(true); setTransferring(true); setMessage(null);
    try {
      if (session.sharedConflict) throw new Error('Resolve the queue conflict before changing output.');
      if (session.sharedRevision === null) throw new Error('Wait for your shared queue to restore before changing output.');
      const current = captureCastLifecycle();
      const result = await castMusic(speaker.id, subset.map((entry) => entry.id), compatibility, { base_revision: session.sharedRevision, current_index: baseIndex, position_seconds: position });
      if (!current()) return;
      applyMusicSharedSnapshot(result.session as MusicSharedSnapshot);
      setMusicCast({ owner, ticket: result.ticket_id, name: speaker.name, playing: true, baseIndex, queueIndices: result.queue_indices, index: result.current_index, position: result.position_seconds, duration: track?.duration ?? playback.duration, volume: null, queued: result.queued_count });
      if (!activeCast) pauseMusic();
      if (result.excluded_count) setMessage(`${result.excluded_count} unsupported or unavailable track${result.excluded_count === 1 ? ' was' : 's were'} excluded from Sonos.`);
      setRoom(null);
    } catch (error) {
      report(error);
    } finally { setDiscovering(false); setTransferring(false); }
  }
  async function playHere() {
    if (!activeCast) { await toggleMusic(); return; }
    const { index: castIndex, position: castPosition } = activeCast;
    const current = captureCastLifecycle();
    const starting = resumeMusicFromCast(queue, castIndex, castPosition);
    // Startup claims its playback generation synchronously.
    const started = generation;
    await starting;
    const ownsOutput = () => {
      const live = musicCast();
      return current() && started === generation && live?.owner === activeCast.owner
        && live.ticket === activeCast.ticket && live.index === castIndex;
    };
    try {
      if (!ownsOutput()) throw new Error('The output changed during transfer.');
      await acknowledgeMusicBrowserOutput(activeCast.ticket);
      if (!ownsOutput()) throw new Error('The output changed during transfer.');
    } catch (error) {
      if (started === generation) pauseMusic();
      throw error;
    }
    await stopMusicCast();
  }

  const selections = useMemo(() => ({ track: track ? [track] : [], album: track ? queue.filter((entry) => entry.album_id ? entry.album_id === track.album_id : entry.album === track.album && entry.artist === track.artist) : [], queue }), [track?.id, queue]);
  async function saveOffline(scope: OfflineScope) {
    if (offlineProgress) return;
    if (!selections[scope].length) return;
    const controller = new AbortController(); download.current = controller; setOfflineProgress({ scope, done: 0, total: 0, preparing: true }); setMessage(null);
    try {
      const albumId = scope === 'album' ? track?.album_id : null;
      const requested = albumId ? await getMusicQueue({ title_id: albumId }) : selections[scope];
      controller.signal.throwIfAborted();
      const candidates = distinct(requested).slice(0, MAX_TRANSFER);
      if (!candidates.length) throw new Error('No tracks are available to save.');
      await enableOfflineShell(); const missing: MusicTrack[] = [];
      for (const candidate of candidates) { controller.signal.throwIfAborted(); if (!await offlineTrack(owner, candidate.id)) missing.push(candidate); }
      setOfflineProgress({ scope, done: 0, total: missing.length, preparing: false });
      for (let done = 0; done < missing.length; done++) { controller.signal.throwIfAborted(); const candidate = missing[done]; const cachedLyrics = candidate.id === track?.id && lyrics ? lyrics : await getMusicLyrics(candidate.id).catch(() => null); await saveOfflineTrack(owner, candidate, controller.signal, cachedLyrics); setSavedIds((ids) => new Set(ids).add(candidate.id)); setOfflineProgress({ scope, done: done + 1, total: missing.length, preparing: false }); }
      setMessage(missing.length ? `${missing.length} ${missing.length === 1 ? 'track is' : 'tracks are'} ready offline.` : 'Those tracks are already available offline.');
    } catch (error) { if (!controller.signal.aborted) report(error); }
    finally { if (download.current === controller) download.current = null; setOfflineProgress(null); }
  }
  async function watchVideo(url: string, itemId?: string) { if (activeCast) { try { await stopMusicCast(); } catch (error) { report(error); return; } } else pauseMusic(); setRoom(null); onWatchVideo(url, itemId); }

  const focusMain = () => document.getElementById('main-content')?.focus();
  function rememberDismissal(value: boolean) {
    setDismissed(value);
    try {
      if (value) localStorage.setItem(dismissalKey(owner), 'true');
      else localStorage.removeItem(dismissalKey(owner));
    } catch { /* local preference only */ }
  }
  async function dismiss() {
    rememberDismissal(true); focusAfter.current = null; focusMain();
    try { await castControl('pause'); }
    catch (error) { rememberDismissal(false); report(error); }
  }

  function resizePlayer(nextExpanded: boolean) {
    focusAfter.current = nextExpanded ? 'dock' : 'mini'; setExpanded(nextExpanded);
  }
  async function togglePlayback(inDock: boolean) {
    if (inDock) focusAfter.current = playing ? 'mini' : 'dock';
    try { await castControl(playing ? 'pause' : 'play'); }
    catch (error) { focusAfter.current = null; report(error); }
  }

  const undoSummary = session.history ? session.history.summary : session.lastMove?.summary;
  const originByOccurrence = useMemo(() => session.sharedEntries.flatMap((entry) => {
    if (entry.kind === 'acquisition') return (entry.tracks ?? []).map(() => 'Requested album');
    const reason = entry.provenance?.reason;
    return (entry.tracks ?? [null]).map(() => reason ? {
      seed_track: 'Mix starting track', same_artist: 'Recommended · Same artist', shared_genre: 'Recommended · Shared genre',
    }[reason] : 'Manual pick');
  }), [session.sharedEntries]);
  if (session.owner !== owner || (!track && !playback.loading && !session.message && !session.sharedEntries.length)) return null;
  const output = musicOutput(transferring ? { ...playback, loading: true } : playback, Boolean(activeCast) && !transferring, session.mode === 'streaming', currentMusicSampleRate());
  const source = [track?.codec?.toUpperCase(), track?.bit_depth ? `${track.bit_depth}-bit` : null,
    track?.sample_rate ? `${track.sample_rate / 1000} kHz` : null].filter(Boolean).join(' · ') || 'Unknown';
  const outputLine = [
    activeCast && !transferring ? activeCast.name : transferring ? null : 'This browser',
    output.delivery,
    output.processing !== 'Unknown' ? output.processing : null,
    output.system !== 'Unknown' ? output.system : null,
    !activeCast && !transferring && session.mode === 'streaming' && session.crossfadeSeconds ? 'Crossfade is unavailable while streaming' : null,
    source + ' source',
  ].filter(Boolean).join(' · ');
  const transferCount = Math.max(0, queue.length - baseIndex), hasGain = track?.gain_db != null || track?.album_gain_db != null;
  const timeline = <TrackPosition waveformId={room === 'listening' && !activeCast && !transferring && duration ? track?.id : undefined} occurrence={JSON.stringify([owner, activeCast?.ticket, index, track?.id])}
    duration={duration} position={position} onSeek={(seconds) => void castControl('seek', seconds).catch(report)} />;
  const transport = (inDock = false) => <div className="music-transport">{!inDock && <button aria-label="Shuffle upcoming tracks" className="g-icon-button" disabled={!canShuffleUpcomingMusic()} onClick={shuffleUpcomingMusic} type="button"><Shuffle aria-hidden="true" /></button>}<button aria-label="Previous track" className="g-icon-button" disabled={!queue.length} onClick={() => void castControl('previous').catch(report)} type="button"><SkipBack fill="currentColor" aria-hidden="true" /></button><button aria-label={playing ? 'Pause music' : 'Play music'} className="music-play-toggle" disabled={playback.loading || !queue.length} onClick={() => void togglePlayback(inDock)} type="button">{playing ? <Pause fill="currentColor" aria-hidden="true" /> : <Play fill="currentColor" aria-hidden="true" />}</button><button aria-label="Next track" className="g-icon-button" disabled={index >= queue.length - 1} onClick={() => void castControl('next').catch(report)} type="button"><SkipForward fill="currentColor" aria-hidden="true" /></button>{!inDock && <button aria-label={`Repeat: ${session.repeat}`} aria-pressed={session.repeat !== 'off'} className="g-icon-button" disabled={Boolean(activeCast)} onClick={repeatMusic} type="button"><Repeat aria-hidden="true" />{session.repeat === 'one' ? <span>1</span> : null}</button>}</div>;

  return <>{dockVisible ? <section aria-label="Music player" className="gallery music-dock" id="music-player" ref={dock}><button aria-label={track ? `Open listening room for ${track.title}` : 'Open listening room'} className="music-dock-track" onClick={() => setRoom('listening')} type="button"><Artwork alt="" className="music-dock-art" src={track?.artwork_url} /><span><strong>{track?.title || (session.sharedEntries.length ? 'Waiting for requested album' : 'Preparing your music…')}</strong><small>{activeCast ? `Playing on ${activeCast.name}` : track?.artist}</small></span></button>{transport(true)}{room === 'listening' && track ? <div className="music-dock-seek" /> : timeline}<div className="music-dock-tools"><button aria-label="Open queue" className="g-icon-button" onClick={() => setRoom('queue')} type="button"><ListMusic aria-hidden="true" /></button><button aria-label="Choose audio output" className="g-icon-button" onClick={() => { setRoom('output'); if (!speakers) void discover(); }} type="button"><Speaker aria-hidden="true" /></button>{track ? <button aria-label="Collapse music player" className="g-icon-button" onClick={() => resizePlayer(false)} type="button"><Minimize2 aria-hidden="true" /></button> : null}<button aria-label="Dismiss music player" className="g-icon-button" disabled={playback.loading} onClick={() => void dismiss()} type="button"><X aria-hidden="true" /></button><button aria-label="Open listening room" className="g-icon-button" onClick={() => setRoom('listening')} type="button"><Maximize2 aria-hidden="true" /></button>{!phone ? <Volume cast={activeCast} onError={report} value={activeCast?.volume ?? session.volume} /> : null}</div>{session.message || playback.error || message ? <p className="music-dock-message" role="status">{message || playback.error || session.message}</p> : null}{session.sharedConflict ? <p className="music-dock-message" role="alert">Queue conflict. <button className="g-text-button" onClick={useServerMusicSession} type="button">Use server</button><button className="g-text-button" onClick={() => void keepDeviceMusicSession()} type="button">Keep this device</button></p> : null}</section> : null}
    {miniVisible && track ? <section aria-label="Mini music player" className="gallery music-mini" ref={mini}>
      <button aria-label={`Expand music player for ${track.title}`} className="music-mini-track" onClick={() => resizePlayer(true)} type="button">
        <Artwork alt="" className="music-mini-art" src={track.artwork_url} />
        <span><strong>{track.title}</strong><small>{playing ? activeCast ? `Playing on ${activeCast.name}` : track.artist : 'Paused'}</small></span>
        <Maximize2 aria-hidden="true" />
      </button>
      <button aria-label={playing ? 'Pause music' : 'Play music'} className="music-play-toggle" disabled={playback.loading} onClick={() => void togglePlayback(true)} type="button">{playing ? <Pause fill="currentColor" aria-hidden="true" /> : <Play fill="currentColor" aria-hidden="true" />}</button>
      <button aria-label="Dismiss music player" className="g-icon-button" disabled={playback.loading} onClick={() => void dismiss()} type="button"><X aria-hidden="true" /></button>
      {message || playback.error || session.message ? <p className="music-mini-message" role="status">{message || playback.error || session.message}</p> : null}
    </section> : null}
    <dialog aria-labelledby="music-room-heading" className={`gallery g-dark music-room${room === 'listening' && hasLyrics ? ' has-lyrics' : ''}`} onCancel={() => setRoom(null)} ref={dialog}><header className="music-room-head"><h2 id="music-room-heading">{room === 'queue' ? 'Your queue' : room === 'output' ? 'Listen on' : room === 'options' ? 'Listening controls' : <><span aria-hidden="true">Now playing</span><span className="sr-only">Listening room</span></>}</h2><button aria-label="Close listening room" className="g-icon-button" onClick={() => setRoom(null)} type="button">{room === 'listening' ? <ChevronDown aria-hidden="true" /> : <X aria-hidden="true" />}</button>{room === 'listening' ? <button type="button" className="g-icon-button" aria-label="Listening controls" onClick={() => setRoom('options')}><Ellipsis aria-hidden="true" /></button> : null}</header>{room !== 'listening' ? <nav aria-label="Listening room sections" className="music-room-tabs">{(['listening', 'queue', 'output'] as const).map((tab) => <button aria-current={room === tab ? 'page' : undefined} className="g-text-button" key={tab} onClick={() => { setRoom(tab); if (tab === 'output' && !speakers) void discover(); }} type="button">{tab === 'listening' ? 'Now playing' : tab === 'queue' ? 'Queue' : 'Output'}</button>)}</nav> : null}
      {room === 'listening' && track ? <div className="music-room-layout"><div className="music-room-record"><RecordSleeve key={track.artwork_url} track={track} /><div className="music-title-line"><h3>{track.title}</h3><TrackFavorite key={track.id} track={track} /></div><p className="music-room-byline"><span>{track.artist}</span><span aria-hidden="true"> · </span><button className="g-text-button" disabled={!onOpenAlbum || !track.album_id} onClick={() => { if (onOpenAlbum && track.album_id) { setRoom(null); onOpenAlbum(track.album_id); } }} type="button">{track.album}</button></p><button className="music-quality" type="button" onClick={() => { setRoom('output'); if (!speakers) void discover(); }}><AudioLines aria-hidden="true" />{source !== 'Unknown' ? source.replace(/^PCM_[A-Z0-9]+/, 'PCM') : output.delivery}</button>{timeline}{transport()}<nav aria-label="Now playing actions" className="music-room-quick-actions"><button aria-label="Output" className="g-text-button" onClick={() => { setRoom('output'); if (!speakers) void discover(); }} type="button"><Speaker aria-hidden="true" /> {activeCast ? "Sonos" : "This browser"} <ChevronRight size={12} aria-hidden="true" /></button><button className="g-text-button" onClick={() => dialog.current?.querySelector<HTMLElement>('.music-lyrics')?.focus()} type="button"><Mic2 aria-hidden="true" /><span className="sr-only">Lyrics</span></button><button className="g-text-button" onClick={() => setRoom('queue')} type="button"><ListMusic aria-hidden="true" /><span className="sr-only">Queue</span></button></nav></div><section aria-label="Lyrics" tabIndex={-1} className="music-lyrics">{lyricCues.length ? <ol>{lyricCues.map((cue, cueIndex) => <li data-cue={cueIndex} key={`${cue.start}:${cueIndex}`}><button aria-current={cueIndex === activeCue ? 'true' : undefined} className={cueIndex === activeCue ? 'is-current' : ''} onClick={() => void castControl('seek', cue.start).catch(report)} type="button">{cue.text}</button></li>)}</ol> : <div>{hasLyrics ? <h3>Lyrics</h3> : null}<p className={hasLyrics ? 'music-plain-lyrics' : 'music-lyrics-status'}>{lyrics?.plain?.trim() || (lyrics?.instrumental ? 'Instrumental' : lyrics?.refreshing ? 'Finding lyrics…' : lyrics?.error || (lyrics === null ? 'Finding lyrics…' : 'Lyrics are not available for this recording yet.'))}</p>{lyrics?.error ? <button className="g-text-button" disabled={Boolean(lyrics.refreshing || lyrics.retry_after_seconds)} onClick={() => { retryLyrics.current = true; setLyricsAttempt((value) => value + 1); }} type="button">Retry lyrics</button> : null}</div>}{hasLyrics && lyrics?.source ? <p className="music-lyrics-source">{lyrics.source}</p> : null}</section><div className="music-room-videos"><MusicVideoRail id={track.id} kind="track" onWatch={(url, itemId) => void watchVideo(url, itemId)} /></div></div> : null}
      {room === 'queue' ? <div className="music-room-queue">
        {undoSummary && !activeCast && !session.sharedConflict ? <p role="status">{undoSummary} <button className="g-text-button" disabled={session.updatingRecommendations || session.undoing} onClick={undoMusicMove} type="button">{session.history ? 'Undo queue change' : 'Undo move'}</button></p> : null}
        {session.sharedConflict ? <p role="alert">The server queue changed. <button className="g-text-button" onClick={useServerMusicSession} type="button">Use server</button> <button className="g-text-button" onClick={() => void keepDeviceMusicSession()} type="button">Keep this device</button></p> : null}
        <div className="music-queue-actions">{mixEnabled && session.sharedEntries.some((entry, i) => i > (session.sharedEntryIndex ?? -1) && entry.kind === 'track' && entry.provenance) ? <button className="g-text-button" disabled={Boolean(activeCast)} onClick={() => void removeUpcomingMusicRecommendations().catch(report)} type="button">Remove upcoming recommendations</button> : null}{onOpenPlaylists ? <button className="g-text-button" onClick={() => { setRoom(null); onOpenPlaylists(); }} type="button">Save or manage playlists</button> : null}<button className="g-text-button" disabled={Boolean(offlineProgress)} onClick={() => void saveOffline('queue')} type="button">Save queue offline{selections.queue.length > MAX_TRANSFER ? ` (next ${MAX_TRANSFER})` : ''}</button></div>{session.sharedEntries.some((entry) => entry.state && entry.state !== 'playable') ? <button className="g-text-button" onClick={() => void refreshMusicSharedSession(owner)} type="button">Refresh requested albums</button> : null}{session.sharedEntries.some((entry) => entry.state && entry.state !== 'playable') ? <section aria-label="Unavailable queue entries" className="music-queue-pending"><div className="music-queue-policy"><p>When a requested album is unavailable</p><MusicChoice label="Unavailable queue policy" disabled={Boolean(activeCast)} onChange={(value) => setMusicUnavailablePolicy(value === 'wait' ? 'wait' : 'skip')} value={session.unavailablePolicy} options={[{ value: 'skip', label: 'Skip it and continue' }, { value: 'wait', label: 'Wait here' }]} /></div><ul>{session.sharedEntries.filter((entry) => entry.state && entry.state !== 'playable').map((entry, entryIndex) => <li key={`${entry.kind}:${entry.kind === 'track' ? entry.item_id : entry.request_id}:${entryIndex}`}>{entry.kind === 'acquisition' ? entry.name || 'Requested album' : 'Track'} · {('message' in entry ? entry.message : undefined) || entry.state}</li>)}</ul><p>Refreshing never starts playback. Choose Play after an imported album appears.</p></section> : null}<ol>{queue.map((entry, queueIndex) => <li aria-current={queueIndex === index ? 'true' : undefined} key={`${entry.id}:${queueIndex}`}><button className="music-queue-track" onClick={() => void playMusicQueue(queue, queueIndex).catch(report)} type="button"><Artwork alt="" src={entry.artwork_url} /><span><strong>{entry.title}</strong><small>{entry.artist} · {entry.album}{originByOccurrence[queueIndex] ? ` · ${originByOccurrence[queueIndex]}` : ''}</small></span><span>{entry.duration ? formatDuration(entry.duration) : ''}</span></button>{!activeCast && !session.sharedConflict && queueIndex > playback.index ? <span><button aria-label={`Move ${entry.title} earlier`} className="g-icon-button" disabled={session.updatingRecommendations || queueIndex <= playback.index + 1} onClick={() => reorderMusic(queueIndex, queueIndex - 1)} type="button"><ChevronUp aria-hidden="true" /></button><button aria-label={`Move ${entry.title} later`} className="g-icon-button" disabled={session.updatingRecommendations || queueIndex === queue.length - 1} onClick={() => reorderMusic(queueIndex, queueIndex + 1)} type="button"><ChevronDown aria-hidden="true" /></button></span> : null}</li>)}</ol><button className="g-text-button" onClick={() => void stopMusicCast().then(async () => { await closeMusic(); setRoom(null); }).catch(report)} type="button">Clear queue</button></div> : null}
      {room === 'options' && track ? <div className="music-room-details-body"><MusicMixButton enabled={mixEnabled} id={track.id} kind="track" name={track.title} /><div className="music-room-options">{mixEnabled ? <label><input checked={session.continuation} onChange={(event) => setMusicContinuation(event.target.checked)} type="checkbox" /> Continue after queue ends</label> : null}<label><input checked={session.normalize} disabled={Boolean(activeCast) || !hasGain} onChange={(event) => normalizeMusic(event.target.checked)} type="checkbox" /> Normalize loudness</label><MusicChoice label="Crossfade" disabled={Boolean(activeCast) || session.mode === 'streaming'} onChange={(value) => setMusicCrossfade(Number(value))} value={String(session.crossfadeSeconds)} options={[{ value: '0', label: 'Off' }, { value: '3', label: '3 seconds' }, { value: '6', label: '6 seconds' }, { value: '12', label: '12 seconds' }]} /><MusicChoice label="Sleep timer" disabled={Boolean(activeCast)} onChange={(value) => setMusicSleepTimer(value ? Number(value) : null)} value={session.sleepUntil ? String(Math.max(1, Math.round((session.sleepUntil - Date.now()) / 60_000))) : ''} displayValue={session.sleepUntil ? `${Math.max(1, Math.round((session.sleepUntil - Date.now()) / 60_000))} min left` : undefined} options={[{ value: '', label: 'Off' }, { value: '15', label: '15 minutes' }, { value: '30', label: '30 minutes' }, { value: '60', label: '1 hour' }]} />{phone ? <Volume cast={activeCast} onError={report} value={activeCast?.volume ?? session.volume} /> : null}</div><p className="music-normalize-note">{activeCast ? 'Loudness matching stays in this browser; crossfade and sleep timer are unavailable on Sonos.' : hasGain ? 'Uses saved ReplayGain or server analysis.' : 'No loudness data is available for this track.'}</p><OfflineActions albumCount={selections.album.length} currentSaved={savedIds.has(track.id)} onCancel={() => download.current?.abort()} onSave={saveOffline} progress={offlineProgress} queueCount={selections.queue.length} />{session.mode === 'gapless' && playback.error ? <button className="g-text-button" onClick={() => void streamMusicCurrent().catch(report)} type="button">Stream track</button> : null}</div> : null}
      {room === 'output' ? <div className="music-output"><p className="music-output-summary">{outputLine}</p>
        <dl aria-label="Signal path">
          <dt>Source</dt><dd>{source}{track && savedIds.has(track.id) ? ' · Saved copy available' : ''}</dd>
          <dt>Delivery</dt><dd>{output.delivery}</dd>
          <dt>Processing</dt><dd>{output.processing}{!activeCast && !transferring && playback.playbackMode && !playback.loading && !playback.error && <>
            {session.normalize && hasGain ? ' · Normalization enabled' : ' · No loudness matching'}
            {session.mode === 'gapless' && session.crossfadeSeconds ? ` · Crossfade set to ${session.crossfadeSeconds} s` : ''}
          </>}</dd>
          <dt>System</dt><dd>{output.system}</dd>
          <dt>Receiver</dt><dd>{output.receiver}</dd>
        </dl>
        <button aria-pressed={!activeCast} className="music-output-device" onClick={() => void playHere().catch(report)} type="button"><Speaker aria-hidden="true" /><span>This browser<small>{activeCast ? 'Return playback here' : output.delivery}</small></span></button><label className="music-compatibility"><input checked={compatibility} onChange={(event) => setCompatibility(event.target.checked)} type="checkbox" /> Compatibility mode <small>16-bit lossless for older Sonos S1 systems</small></label><header className="music-section-head"><h3>Sonos</h3><button className="g-text-button" disabled={discovering} onClick={() => void discover()} type="button">{discovering ? 'Looking for speakers…' : 'Refresh'}</button></header>{transferCount > MAX_TRANSFER ? <p className="music-note">Sonos will receive the next {MAX_TRANSFER} of {transferCount} queued tracks. Return here later to send the following set.</p> : <p className="music-note">Sonos will receive {transferCount} {transferCount === 1 ? 'track' : 'tracks'}.</p>}{speakers?.map((speaker) => <button className="music-output-device" disabled={discovering} key={speaker.id} onClick={() => void castTo(speaker)} type="button"><Speaker aria-hidden="true" /><span>{speaker.name}<small>{speaker.model} · {compatibility ? '16-bit compatibility' : 'up to 24-bit / 48 kHz'}</small></span></button>)}{speakers && !speakers.length ? <p className="music-note">No Sonos speakers found. Check that the server and speakers share a network, then refresh.</p> : null}</div> : null}{message || session.message || playback.error ? <p className="music-note" role="status">{message || playback.error || session.message}</p> : null}</dialog></>;
}

function RecordSleeve({ track }: { track: MusicTrack }) {
  const wash = useRef<HTMLCanvasElement>(null);
  return <div className="music-room-cover" onLoadCapture={(event) => {
    // Reuse the decoded sleeve once. Scaling a tiny canvas avoids a full-screen blur on each tick.
    if (event.target instanceof HTMLImageElement) wash.current?.getContext('2d')?.drawImage(event.target, 0, 0, 3, 3);
  }}>
    <canvas aria-hidden="true" ref={wash} width={3} height={3} />
    <Artwork alt={`Cover of ${track.album}`} className="music-room-art" src={track.artwork_url}
      fallback={<span aria-hidden="true">{Array.from(track.album || track.title).slice(0, 2).join('')}</span>} />
  </div>;
}

function TrackPosition({ waveformId, occurrence, duration, position, onSeek }: { waveformId?: string; occurrence: string; duration: number; position: number; onSeek: (seconds: number) => void }) {
  const drag = useRef<{ id: number; target?: number; cancelled?: boolean } | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const path = useMusicWaveform(waveformId);
  const elapsed = Math.min(preview ?? position, duration || 0);
  const waveformProgress = `${duration > 0 ? Math.max(0, Math.min(100, 100 * elapsed / duration)) : 0}%`;
  function cancel() {
    if (drag.current) drag.current.cancelled = true;
    setPreview(null);
  }
  // Keep focus and capture on the same input, but discard the old occurrence's gesture.
  useLayoutEffect(cancel, [occurrence]);
  function interrupt(event: React.PointerEvent<HTMLInputElement>) {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    setPreview(null);
  }
  return <label className="music-dock-seek" data-preview={preview !== null || undefined}>
    {path && duration > 0 ? <svg className="music-waveform" aria-hidden="true" viewBox="0 0 300 48" preserveAspectRatio="none">
      <path className="music-waveform-base" d={path} />
      <path className="music-waveform-played" d={path} style={{ '--music-waveform-progress': waveformProgress } as CSSProperties} />
      <line x1={300 * elapsed / duration} x2={300 * elapsed / duration} y1="0" y2="48" className="music-playhead" />
    </svg> : null}
    <input aria-label="Track position" aria-valuetext={`${formatDuration(elapsed)} of ${formatDuration(duration)}`}
      disabled={!duration} max={duration || 1} min={0} step="0.1" type="range" value={elapsed}
      onPointerDown={(event) => {
        if (event.button > 0 || event.isPrimary === false || drag.current) {
          event.preventDefault();
          return;
        }
        drag.current = { id: event.pointerId };
        event.currentTarget.setPointerCapture?.(event.pointerId);
      }}
      onChange={(event) => {
        const seconds = event.currentTarget.valueAsNumber;
        if (!drag.current) onSeek(seconds);
        else if (!drag.current.cancelled) {
          drag.current.target = seconds;
          setPreview(seconds);
        }
      }}
      onPointerUp={(event) => {
        const pending = drag.current;
        if (!pending || event.pointerId !== pending.id) return;
        drag.current = null;
        setPreview(null);
        if (!pending.cancelled && pending.target !== undefined) onSeek(pending.target);
      }}
      onPointerCancel={interrupt}
      onLostPointerCapture={interrupt}
      onBlur={cancel}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && drag.current) {
          event.preventDefault();
          cancel();
        }
      }} />
    <span aria-hidden="true" className="music-time"><span>{formatDuration(elapsed)}</span><span className="music-total"> / {formatDuration(duration)}</span><span className="music-remaining">−{formatDuration(Math.max(0, duration - elapsed))}</span></span>
  </label>;
}

function Volume({ cast, value, onError }: { cast: MusicCastSession | null; value: number; onError: (error: unknown) => void }) { return <label className="music-volume"><Volume2 aria-hidden="true" /><span className="sr-only">Music volume</span><input max="1" min="0" onChange={(event) => { const next = Number(event.target.value); if (cast) void sendMusicCastControl(cast, 'volume', next).catch(onError); else setMusicVolume(next); }} step="0.01" type="range" value={value} /></label>; }

function OfflineActions({ currentSaved, progress, queueCount, albumCount, onCancel, onSave }: { currentSaved: boolean; progress: { scope: OfflineScope; done: number; total: number; preparing: boolean } | null; queueCount: number; albumCount: number; onCancel: () => void; onSave: (scope: OfflineScope) => void }) {
  const status = progress ? progress.preparing ? 'Checking saved tracks…' : `Saved ${progress.done} of ${progress.total}` : null;
  return <div className="music-offline-actions"><button className="g-text-button" disabled={Boolean(progress) || currentSaved} onClick={() => onSave('track')} type="button"><ArrowDownToLine aria-hidden="true" />{currentSaved ? 'Track available offline' : 'Save track'}</button><button className="g-text-button" disabled={Boolean(progress) || albumCount < 1} onClick={() => onSave('album')} type="button">Save album{albumCount > MAX_TRANSFER ? ` (first ${MAX_TRANSFER})` : ''}</button><button className="g-text-button" disabled={Boolean(progress) || queueCount < 1} onClick={() => onSave('queue')} type="button">Save queue{queueCount > MAX_TRANSFER ? ` (next ${MAX_TRANSFER})` : ''}</button>{progress ? <><span aria-live="polite" role="status">{status}</span><button className="g-text-button" onClick={onCancel} type="button">Cancel</button></> : null}</div>;
}
