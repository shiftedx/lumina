import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { requestJson } from '../../api';
import { formatDuration } from '../../utils';
import { Artwork } from '../../Artwork';
import { AudioLines, Disc3, Info, Speaker, X } from '../../luminaIcons';
import { currentMusicSampleRate, observeMusicLevels, type MusicSession } from './musicSession';
import type { MusicCastSession } from './musicCastSession';
import type { MusicTrack } from './musicTypes';
import './signalPath.css';

type TimelineProps = { trackId: string; position: number; duration: number; horizon: boolean; onSeek: (seconds: number) => void };

export function MusicTimeline({ trackId, position, duration, horizon, onSeek }: TimelineProps) {
  const [wave, setWave] = useState<{ id: string; path: string }>();
  useEffect(() => {
    if (horizon) return;
    const controller = new AbortController();
    const { signal } = controller;
    void requestJson<{ version: number; peaks: string } | null>(`/api/music/tracks/${encodeURIComponent(trackId)}/waveform`, undefined, {
      signal,
    })
      .then((data) => {
        if (signal.aborted || data?.version !== 1 || typeof data.peaks !== 'string' || data.peaks.length !== 344) return;
        const bytes = atob(data.peaks);
        if (bytes.length !== 256) return;
        const path = Array.from(bytes, (byte, x) => {
          const peak = Math.max(1, byte.charCodeAt(0));
          return `M${x + 0.5} ${256 - peak}v${peak * 2}`;
        }).join('');
        setWave({ id: trackId, path });
      })
      .catch(() => {
        /* Older servers and offline playback use the plain seek bar. */
      });
    return () => controller.abort();
  }, [trackId, horizon]);
  const fraction = duration > 0 ? Math.min(1, Math.max(0, position / duration)) : 0;
  const path = !horizon && wave?.id === trackId ? wave.path : null;
  return (
    <div className="music-timeline">
      <div className={path ? 'music-peaks' : 'music-plain-track'}>
        {[false, true].map((played) => (
          <div key={String(played)} aria-hidden="true" style={played ? { clipPath: `inset(0 ${(1 - fraction) * 100}% 0 0)` } : undefined}>
            {path && (
              <svg width="100%" height="100%" viewBox="0 0 256 512" preserveAspectRatio="none">
                <path d={path} stroke="currentColor" strokeWidth=".68" />
              </svg>
            )}
          </div>
        ))}
        <i style={{ left: `${fraction * 100}%` }} />
        <input
          type="range"
          aria-label="Seek in track"
          aria-description={path ? 'Track waveform' : undefined}
          aria-valuetext={formatDuration(position)}
          min={0}
          max={duration || 1}
          step={0.1}
          disabled={!duration}
          value={fraction * (duration || 1)}
          onChange={(event) => onSeek(Number(event.target.value))}
        />
      </div>
      <div className="music-times">
        <span>{formatDuration(position)}</span>
        <span>{formatDuration(duration)}</span>
      </div>
    </div>
  );
}

function Levels({ trackId }: { trackId: string }) {
  const bars = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = bars.current;
    if (!node || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const stop = observeMusicLevels((left, right) => {
      node.style.setProperty('--left', String(left));
      node.style.setProperty('--right', String(right));
    });
    node.hidden = !stop;
    return stop;
  }, [trackId]);
  return (
    <div className="music-levels" ref={bars} aria-hidden="true" hidden>
      L<i />R<i />
    </div>
  );
}

type SignalProps = {
  track: MusicTrack;
  session: MusicSession;
  cast: MusicCastSession | null;
  sheet: RefObject<HTMLDialogElement | null>;
  playing: boolean;
  children?: ReactNode;
};

export function MusicSignalPath({ track, session, cast, playing, children, sheet }: SignalProps) {
  const rate = cast ? null : currentMusicSampleRate();
  const source = [track.bit_depth && `${track.bit_depth}-bit`, track.sample_rate && `${track.sample_rate / 1000} kHz`]
    .filter(Boolean)
    .join(' / ');
  const normalization = !session.normalize ? 'Off' : track.gain_db != null || track.album_gain_db != null ? 'Enabled' : 'No gain data';
  return (
    <div className="music-signal">
      <button type="button" aria-label="Signal path" aria-haspopup="dialog" onClick={() => sheet.current?.showModal()}>
        <strong>{track.codec?.toUpperCase() || 'Source'}</strong> {source || 'Signal path'} <Info size={16} aria-hidden="true" />
      </button>
      {!cast && session.mode === 'gapless' && playing && track.channels === 2 && <Levels trackId={track.id} />}
      <dialog aria-label="Signal path" ref={sheet} onCancel={(event) => event.stopPropagation()}>
        <header>
          <h2>Signal path</h2>
          <button type="button" className="g-icon-button" aria-label="Close signal path" onClick={() => sheet.current?.close()}>
            <X />
          </button>
        </header>
        <div className="music-signal-title">
          <Artwork alt="" src={track.artwork_url} />
          <div>
            <b>{track.title}</b>
            <br />
            {track.artist} · {track.album}
          </div>
        </div>
        <dl>
          <dt>
            <Disc3 aria-hidden="true" /> Source recording
          </dt>
          <dd>
            {[track.codec?.toUpperCase(), source, track.channels === 1 ? 'Mono' : track.channels && `${track.channels} channels`]
              .filter(Boolean)
              .join(' · ') || 'Format unavailable'}
          </dd>
          <dt>
            <AudioLines aria-hidden="true" /> Playback
          </dt>
          <dd className="music-quality">{children}</dd>
          {!cast && (
            <dd>
              Loudness normalization · {normalization}
              <br />
              Crossfade ·{' '}
              {session.mode === 'streaming'
                ? 'Unavailable while streaming'
                : session.crossfadeSeconds
                  ? `${session.crossfadeSeconds} seconds`
                  : 'Off'}
            </dd>
          )}
          <dt>
            <Speaker aria-hidden="true" /> {cast?.name || 'This browser'}
          </dt>
          <dd>
            {rate && `Audio context · ${rate / 1000} kHz. `}Output rate unknown. {cast ? 'The receiver' : 'The browser'} does not report the
            final hardware format.
          </dd>
        </dl>
      </dialog>
    </div>
  );
}
