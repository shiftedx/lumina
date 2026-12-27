import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowLeft, Download, ListMusic, Pause, Play, SkipBack, SkipForward, Trash2, Volume2, WifiOff } from '../../luminaIcons';

import '../../styles/app.css';
import { MAX_DECODED_AUDIO_BYTES, MusicEngine, type MusicEngineState } from './musicEngine';
import {
  clearOfflineMusic, enableOfflineShell, lastOfflineOwner, offlineTrack, offlineInventory, removeOfflineTrack,
  type OfflineInventoryItem,
} from './musicOffline';
import './offline.css';
import { readMusicCheckpoint, saveOfflineResumePosition } from './musicCheckpoint';

const EMPTY_PLAYBACK: MusicEngineState = { index: -1, position: 0, duration: 0, playing: false, loading: false, error: null };
type NativeOfflinePlayback = { audio: HTMLAudioElement; url: string; index: number };

function formatTime(value: number | null | undefined): string {
  const seconds = value && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function messageFor(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function predictedDecodedBytes(track: OfflineInventoryItem['track']): number | null {
  if (![track.duration, track.sample_rate, track.channels].every((value) => typeof value === 'number' && Number.isFinite(value) && value > 0)) return null;
  return track.duration! * track.sample_rate! * track.channels! * Float32Array.BYTES_PER_ELEMENT;
}

function offlineMime(track: OfflineInventoryItem['track']): string {
  const codec = (track.codec || '').toLowerCase();
  if (codec.includes('flac')) return 'audio/flac';
  if (/opus|vorbis|^ogg$/.test(codec)) return 'audio/ogg';
  if (/mp3|mpeg/.test(codec)) return 'audio/mpeg';
  if (/aac|m4a/.test(codec)) return 'audio/mp4';
  if (/pcm|wav/.test(codec)) return 'audio/wav';
  return 'application/octet-stream';
}

function Artwork({ entry, size = 'small' }: { entry: OfflineInventoryItem | null; size?: 'small' | 'large' }) {
  if (entry?.artwork) return <img alt="" className={`offline-art offline-art-${size}`} src={entry.artwork} />;
  return <span aria-hidden="true" className={`offline-art offline-art-${size} offline-art-placeholder`}><span /></span>;
}

function subscribeOwner(refresh: () => void) {
  window.addEventListener('storage', refresh);
  window.addEventListener('pageshow', refresh);
  return () => {
    window.removeEventListener('storage', refresh);
    window.removeEventListener('pageshow', refresh);
  };
}

export function OfflineListening() {
  const owner = useSyncExternalStore(subscribeOwner, lastOfflineOwner);
  return <OfflinePlayer key={owner} owner={owner} />;
}

function OfflinePlayer({ owner }: { owner: string | null }) {
  const [inventory, setInventory] = useState<OfflineInventoryItem[]>([]);
  const { tracks, missing, bytes, partial } = useMemo(() => {
    const tracks = inventory.filter((item) => item.bytes > 0);
    const missing = inventory.filter((item) => !item.bytes);
    const albums = new Set(tracks.map((item) => item.track.album_id));
    const partial = new Set(missing.map((item) => item.track.album_id).filter((id) => id && albums.has(id)));
    const saved = new Set(tracks.map((item) => item.track.id));
    for (const item of inventory) {
      const album = item.track.album_id;
      if (album && albums.has(album) && item.removedIds?.some((id) => !saved.has(id))) partial.add(album);
    }
    return { tracks, missing, bytes: tracks.reduce((sum, item) => sum + item.bytes, 0), partial };
  }, [inventory]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [playback, setPlayback] = useState<MusicEngineState>(EMPTY_PLAYBACK);
  const [volume, setVolume] = useState(.8);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [shellError, setShellError] = useState<string | null>(null);
  const [nativeStreaming, setNativeStreaming] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const engineRef = useRef<MusicEngine | null>(null);
  const playGeneration = useRef(0);
  const nativeRef = useRef<NativeOfflinePlayback | null>(null);
  const resumeTrack = useRef<number | null>(null);
  const checkpoint = useMemo(() => owner ? readMusicCheckpoint(owner) : null, [owner, refreshKey]);
  const savedResume = checkpoint?.localOutput !== false && checkpoint
    && !(checkpoint.unavailablePolicy === 'wait' && checkpoint.entryIndex != null
      && checkpoint.entries?.[checkpoint.entryIndex]?.kind === 'acquisition'
      && checkpoint.entries[checkpoint.entryIndex].state !== 'playable') ? checkpoint : null;
  const savedTrack = savedResume?.queue[savedResume.index];
  const indexes = useMemo(() => new Map(tracks.map(({ track }, index) => [track.id, index])), [tracks]);
  const resumeIndex = savedTrack ? indexes.get(savedTrack.id) ?? -1 : -1;
  const checkpointPosition = useRef<{ seconds: number; started: boolean } | null>(null);

  useEffect(() => {
    const flush = () => {
      const progress = checkpointPosition.current;
      if (owner && savedResume && progress?.started) saveOfflineResumePosition(owner, savedResume, progress.seconds);
    };
    window.addEventListener('pagehide', flush);
    return () => window.removeEventListener('pagehide', flush);
  }, [owner, savedResume]);

  useEffect(() => {
    const progress = checkpointPosition.current;
    if (!progress || playback.index < 0 || playback.loading || playback.error) return;
    if (playback.playing) progress.started = true;
    progress.seconds = playback.position;
    if (!playback.playing && progress.started && owner && savedResume) {
      saveOfflineResumePosition(owner, savedResume, progress.seconds);
    }
  }, [owner, playback, savedResume]);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setError(null);
    setInventory([]);
    if (!owner) {
      setSelectedId(null);
      setLoading(false);
      return () => { current = false; };
    }
    void offlineInventory(owner).then((entries) => {
      if (!current || owner !== lastOfflineOwner()) return;
      setInventory(entries);
      entries = entries.filter((item) => item.bytes);
      setSelectedId((selected) => entries.some((entry) => entry.track.id === selected) ? selected : entries[0]?.track.id ?? null);
      setLoading(false);
    }, (reason) => {
      if (!current) return;
      setError(messageFor(reason, 'Could not read saved music.'));
      setLoading(false);
    });
    return () => { current = false; };
  }, [owner, refreshKey]);

  useEffect(() => {
    let current = true;
    void enableOfflineShell().catch((reason) => {
      if (current) setShellError(messageFor(reason, 'Offline setup failed.'));
    });
    return () => { current = false; };
  }, []);

  useEffect(() => () => {
    playGeneration.current++;
    engineRef.current?.dispose();
    releaseNativeAudio();
  }, []);

  const active = tracks[playback.index] ?? null;
  const selectedIndex = (selectedId ? indexes.get(selectedId) : undefined) ?? (active ? playback.index : tracks.length ? 0 : -1);
  const selected = tracks[selectedIndex] ?? null;
  const activeCue = selected?.lyrics?.cues.reduce((current, cue, index) => cue.start <= playback.position && active?.track.id === selected.track.id ? index : current, -1) ?? -1;
  const duration = playback.duration || active?.track.duration || 0;

  function releaseNativeAudio() {
    const native = nativeRef.current;
    nativeRef.current = null;
    if (native) {
      const { audio } = native;
      audio.onloadedmetadata = audio.ontimeupdate = audio.onplaying = null;
      audio.onpause = audio.onended = audio.onerror = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      URL.revokeObjectURL(native.url);
    }
  }

  function disposePlayer() {
    playGeneration.current++;
    engineRef.current?.dispose();
    engineRef.current = null;
    releaseNativeAudio();
    setNativeStreaming(false);
    setPlayback(EMPTY_PLAYBACK);
  }

  function engine() {
    if (engineRef.current) return engineRef.current;
    const created = new MusicEngine({
      onChange: (state) => setPlayback({ ...state, index: resumeTrack.current !== null && state.index >= 0 ? resumeTrack.current : state.index }),
      getAudio: async (source, signal, report) => {
        if (!owner) throw new Error('Select an offline account.');
        const saved = await offlineTrack(owner, source.id);
        if (signal.aborted || owner !== lastOfflineOwner()) throw new DOMException('Playback cancelled.', 'AbortError');
        if (!saved) {
          setRefreshKey((key) => key + 1);
          throw new Error('Track unavailable. Reconnect and save it again.');
        }
        report?.('saved');
        return saved.audio;
      },
    });
    created.setVolume(volume);
    engineRef.current = created;
    return created;
  }

  async function playNative(index: number, position: number, fromCheckpoint = false) {
    const entry = tracks[index];
    if (!entry) return;
    disposePlayer();
    const generation = playGeneration.current;
    const saved = await offlineTrack(entry.owner, entry.track.id);
    if (generation !== playGeneration.current || entry.owner !== lastOfflineOwner()) return;
    if (!saved) {
      setRefreshKey((key) => key + 1);
      throw new Error('Track unavailable. Reconnect and save it again.');
    }
    const url = URL.createObjectURL(new Blob([saved.audio], { type: offlineMime(entry.track) }));
    const audio = new Audio(url);
    const native = { audio, url, index };
    nativeRef.current = native;
    audio.preload = 'auto';
    audio.volume = volume;
    audio.onloadedmetadata = () => {
      if (nativeRef.current !== native) return;
      try { audio.currentTime = Math.min(Math.max(0, position), Number.isFinite(audio.duration) ? audio.duration : position); } catch { /* seekability follows */ }
      setPlayback((value) => ({ ...value, duration: Number.isFinite(audio.duration) ? audio.duration : entry.track.duration ?? 0, position: audio.currentTime || position }));
    };
    audio.ontimeupdate = () => { if (nativeRef.current === native) setPlayback((value) => ({ ...value, position: audio.currentTime })); };
    audio.onplaying = () => { if (nativeRef.current === native) setPlayback((value) => ({ ...value, playing: true, loading: false, error: null })); };
    audio.onpause = () => { if (nativeRef.current === native && !audio.ended) setPlayback((value) => ({ ...value, playing: false, loading: false })); };
    audio.onended = () => {
      if (nativeRef.current !== native) return;
      const hasNext = !fromCheckpoint && index + 1 < tracks.length;
      setPlayback((value) => ({ ...value, position: value.duration, playing: false, loading: hasNext }));
      if (hasNext) void playAt(index + 1);
    };
    audio.onerror = () => {
      if (nativeRef.current === native) setPlayback((value) => ({ ...value, playing: false, loading: false, error: 'This saved track is not supported by the browser.' }));
    };
    setNativeStreaming(true);
    setPlayback({ ...EMPTY_PLAYBACK, index, position, duration: entry.track.duration ?? 0, loading: true });
    try { audio.currentTime = Math.max(0, position); } catch { /* metadata will apply the position */ }
    await audio.play();
    if (nativeRef.current === native) setPlayback({ index, position: audio.currentTime || position, duration: Number.isFinite(audio.duration) ? audio.duration : entry.track.duration ?? 0, playing: true, loading: false, error: null, playbackMode: 'native' });
  }

  async function playAt(index: number, position = 0, fromCheckpoint = false) {
    const entry = tracks[index];
    if (!entry) return;
    playGeneration.current++;
    if (checkpointPosition.current?.started && owner && savedResume) {
      saveOfflineResumePosition(owner, savedResume, checkpointPosition.current.seconds);
    }
    resumeTrack.current = fromCheckpoint ? index : null;
    checkpointPosition.current = fromCheckpoint ? { seconds: position, started: false } : null;
    setSelectedId(entry.track.id);
    setNotice(null);
    setError(null);
    try {
      const predicted = predictedDecodedBytes(entry.track);
      if (predicted === null || predicted > MAX_DECODED_AUDIO_BYTES) {
        await playNative(index, position, fromCheckpoint);
        return;
      }
      // A prior oversized track may still be owned by the native media element.
      // Release it before Web Audio starts so the offline page has one output.
      if (nativeRef.current) disposePlayer();
      const queue = fromCheckpoint ? [entry] : tracks;
      await engine().play(queue.map((saved) => ({
        id: saved.track.id,
        url: saved.track.audio_url,
        duration: saved.track.duration ?? undefined,
        sampleRate: saved.track.sample_rate ?? undefined,
        channels: saved.track.channels ?? undefined,
      })), fromCheckpoint ? 0 : index, position);
    } catch (reason) {
      if (reason instanceof Error && reason.message.includes('decoded-memory budget')) {
        try { await playNative(index, position, fromCheckpoint); return; } catch (nativeReason) { reason = nativeReason; }
      }
      if (!(reason instanceof DOMException && reason.name === 'AbortError')) setError(messageFor(reason, 'Could not play saved track.'));
    }
  }

  async function togglePlayback() {
    setNotice(null);
    setError(null);
    try {
      if (playback.playing) {
        if (nativeRef.current) nativeRef.current.audio.pause(); else engineRef.current?.pause();
      } else if (nativeRef.current && playback.index >= 0) {
        await nativeRef.current.audio.play();
      } else if (engineRef.current && playback.index >= 0) {
        await engineRef.current.resume();
      } else if (selectedIndex >= 0) {
        await playAt(selectedIndex);
      }
    } catch (reason) {
      setError(messageFor(reason, 'Playback could not continue.'));
    }
  }

  async function step(direction: 1 | -1) {
    try {
      if (resumeTrack.current !== null) return;
      if (nativeRef.current && playback.index >= 0) {
        await playAt(Math.max(0, Math.min(tracks.length - 1, playback.index + direction)));
      } else if (!engineRef.current || playback.index < 0) {
        await playAt(Math.max(0, selectedIndex + (direction === 1 ? 1 : 0)));
      } else if (direction === 1) {
        await engineRef.current.next();
      } else {
        await engineRef.current.previous();
      }
    } catch (reason) {
      setError(messageFor(reason, 'Playback could not continue.'));
    }
  }

  async function seek(position: number) {
    try {
      if (nativeRef.current) nativeRef.current.audio.currentTime = Math.max(0, Math.min(position, playback.duration || position));
      else await engineRef.current?.seek(position);
    }
    catch (reason) { setError(messageFor(reason, 'The track could not seek.')); }
  }

  function changeVolume(next: number) {
    const value = Math.max(0, Math.min(1, next));
    setVolume(value);
    engineRef.current?.setVolume(value);
    if (nativeRef.current) nativeRef.current.audio.volume = value;
  }

  async function remove(entry?: OfflineInventoryItem) {
    if (!owner) return;
    disposePlayer();
    setError(null);
    try {
      if (entry) await removeOfflineTrack(owner, entry.track.id);
      else await clearOfflineMusic(owner);
      setNotice(entry ? `Removed ${entry.track.title} from this device.` : 'Saved music cleared from this device.');
      setRefreshKey((value) => value + 1);
    } catch (reason) {
      setError(messageFor(reason, 'Saved music could not be removed.'));
    }
  }

  const playerTitle = active?.track.title || selected?.track.title || 'Choose a saved track';
  const playLabel = playback.playing ? 'Pause music' : 'Play music';

  return <div className="offline-listening">
    <a className="offline-skip" href="#offline-main">Skip to saved music</a>
    <header className="offline-header">
      <a className="offline-wordmark g-brand is-bar" href="/audio"><img aria-hidden="true" className="g-brand-sun" src="/media-mark.svg?v=lumina-5" width="32" height="20" alt="" /><span className="g-brand-word">Lumina</span><span className="offline-wordmark-context">/ Offline</span></a>
      <div className="offline-header-actions"><span className="offline-connection"><WifiOff aria-hidden="true" /> No connection required</span><a className="offline-backlink" href="/audio"><ArrowLeft aria-hidden="true" /> Back to Music</a></div>
    </header>

    <main className="offline-main" id="offline-main" tabIndex={-1}>
      <section className="offline-intro" aria-labelledby="offline-heading">
        <div><p className="offline-eyebrow"><Download aria-hidden="true" /> Saved on this device</p><h1 id="offline-heading">Offline listening</h1><p className="offline-lede">Your saved music stays available when the server is out of reach.</p></div>
        <div className="offline-intro-mark" aria-hidden="true"><ListMusic /></div>
      </section>

      {shellError ? <p className="offline-message" role="status">{shellError} Saved tracks can still be played while this page remains open.</p> : null}
      {error ? <p className="offline-message is-error" role="alert">{error}</p> : null}
      {notice ? <p className="offline-message" role="status">{notice}</p> : null}
      {!loading && inventory.length > 0 ? <p className="offline-message">{tracks.length} playable · {bytes.toLocaleString()} audio bytes · {missing.length} unavailable</p> : null}
      {missing.map(({ key, track }) => <p className="offline-message" key={key}>
        {track.title} · {track.album}{partial.has(track.album_id) ? ' (partial album)' : ''} · Unavailable. <a href="/audio">Reconnect and save again in Music</a>
      </p>)}
      {!loading && savedResume && savedTrack ? <section className="offline-message" aria-label="Resume saved queue">
        <strong>{savedTrack.title}</strong>
        <p>Queue item {savedResume.index + 1} · {formatTime(savedResume.position)}</p>
        {resumeIndex < 0 ? <p>Download this track when connected to resume offline.</p>
          : <button className="offline-button" onClick={() => void playAt(resumeIndex, savedResume.position, true)} type="button">
            <Play aria-hidden="true" /> Resume saved queue
          </button>}
      </section> : null}

      {loading ? <div className="offline-loading" role="status"><span className="offline-loading-bar" /><span className="offline-loading-bar is-short" /><span className="offline-loading-bar" /></div> : tracks.length ? <div className="offline-layout">
        <section aria-labelledby="offline-player-heading" className="offline-player">
          <div className="offline-player-art"><Artwork entry={active || selected} size="large" /></div>
          <div className="offline-player-copy"><p className="offline-eyebrow">{playback.playing ? 'Now playing' : 'Selected track'}</p><h2 id="offline-player-heading">{playerTitle}</h2><p>{(active || selected)?.track.artist || 'Saved music'}</p><small>{(active || selected)?.track.album || 'Offline queue'}</small></div>
          <div className="offline-transport" aria-label="Offline playback controls">
            <button aria-label="Previous track" className="offline-icon-button" disabled={tracks.length < 1 || resumeTrack.current !== null} onClick={() => void step(-1)} type="button"><SkipBack aria-hidden="true" /></button>
            <button aria-label={playLabel} className="offline-play-button" disabled={!selected} onClick={() => void togglePlayback()} type="button">{playback.playing ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}</button>
            <button aria-label="Next track" className="offline-icon-button" disabled={tracks.length < 1 || resumeTrack.current !== null || playback.index >= tracks.length - 1} onClick={() => void step(1)} type="button"><SkipForward aria-hidden="true" /></button>
          </div>
          <label className="offline-seek"><span className="sr-only">Track position</span><input aria-label="Track position" disabled={!playback.duration} max={duration || 1} min="0" onChange={(event) => void seek(Number(event.target.value))} step="0.1" type="range" value={Math.min(playback.position, duration || 0)} /><span><time>{formatTime(playback.position)}</time><time>{formatTime(duration)}</time></span></label>
          <label className="offline-volume"><Volume2 aria-hidden="true" /><span className="sr-only">Volume</span><input aria-label="Volume" max="1" min="0" onChange={(event) => changeVolume(Number(event.target.value))} step="0.01" type="range" value={volume} /></label>
          {playback.loading ? <p className="offline-player-status" role="status">Loading saved audio…</p> : playback.error ? <p className="offline-player-status is-error" role="alert">{playback.error}</p> : <p className="offline-player-status" role="status">{nativeStreaming ? playback.playing ? `Streaming saved source · ${playerTitle}` : 'Streaming playback is paused.' : playback.playing ? `Playing ${playerTitle}` : 'Playback is paused.'}</p>}
        </section>

        <section aria-labelledby="offline-library-heading" className="offline-library">
          <header className="offline-section-head"><div><p className="offline-eyebrow">{tracks.length} {tracks.length === 1 ? 'track' : 'tracks'}</p><h2 id="offline-library-heading">Saved queue</h2></div><div className="offline-library-actions"><button className="offline-button is-primary" onClick={() => void playAt(0)} type="button"><Play aria-hidden="true" /> Play all</button><button className="offline-button" onClick={() => void remove()} type="button"><Trash2 aria-hidden="true" /> Clear all</button></div></header>
          <ol className="offline-track-list">{tracks.map((entry, index) => <li aria-current={entry.track.id === active?.track.id ? 'true' : undefined} className={entry.track.id === active?.track.id ? 'is-active' : ''} key={entry.key}>
            <button aria-label={`Play ${entry.track.title}`} className="offline-track-main" onClick={() => void playAt(index)} type="button"><Artwork entry={entry} /><span className="offline-track-copy"><strong>{entry.track.title}</strong><span>{entry.track.artist} · {entry.track.album}{partial.has(entry.track.album_id) ? ' (partial album)' : ''}</span>
              <span>{entry.compatible ? 'Compatible · ' : ''}{entry.track.codec?.toUpperCase() || 'Unknown format'}{entry.track.bit_depth ? ` · ${entry.track.bit_depth}-bit` : ''}{entry.track.sample_rate ? ` · ${entry.track.sample_rate} Hz` : ''} · {entry.bytes.toLocaleString()} bytes</span></span><time>{formatTime(entry.track.duration)}</time></button>
            <button aria-label={`Remove ${entry.track.title}`} className="offline-icon-button offline-remove-button" onClick={() => void remove(entry)} type="button"><Trash2 aria-hidden="true" /></button>
          </li>)}</ol>
        </section>

        <section aria-labelledby="offline-lyrics-heading" className="offline-lyrics">
          <header className="offline-section-head"><div><p className="offline-eyebrow">{selected?.track.title || 'Select a track'}</p><h2 id="offline-lyrics-heading">Cached lyrics</h2></div></header>
          {selected?.lyrics?.cues.length ? <ol>{selected.lyrics.cues.map((cue, index) => <li key={`${cue.start}:${index}`}><button aria-current={selected.track.id === active?.track.id && index === activeCue ? 'true' : undefined} className={selected.track.id === active?.track.id && index === activeCue ? 'is-current' : ''} onClick={() => void playAt(selectedIndex, cue.start)} type="button">{cue.text}</button></li>)}</ol> : <p className="offline-plain-lyrics">{selected?.lyrics?.instrumental ? 'Instrumental' : selected?.lyrics?.plain || 'Lyrics were not saved with this track.'}</p>}
          {selected?.lyrics?.source ? <p className="offline-lyrics-source">{selected.lyrics.source}</p> : null}
        </section>
      </div> : <section className="offline-empty" aria-labelledby="offline-empty-heading"><div className="offline-empty-icon" aria-hidden="true"><Download /></div><h2 id="offline-empty-heading">No playable tracks</h2><p>{!inventory.length && 'Download history unknown. '}Save tracks from Music while you are online, then they will appear here for listening without the server.</p><a className="offline-button is-primary" href="/audio"><ArrowLeft aria-hidden="true" /> Go to Music</a></section>}
    </main>
  </div>;
}

const root = document.getElementById('root');
if (root) {
  import('react-dom/client').then(({ createRoot }) => createRoot(root).render(<OfflineListening />));
}
