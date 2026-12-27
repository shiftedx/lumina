/**
 * The album page: a 1:1 cover above the title, artist line, file facts, genres, Play,
 * Shuffle and Favorite, and the tracklist by disc. GalleryTitlePage renders it for an album and keeps the fetch, the
 * summary cache, focus and Back.
 */
import { type CSSProperties, type KeyboardEvent, type MouseEvent, type Ref, useEffect, useRef, useState } from 'react';
import { Check, ChevronLeft, Heart, Pencil, Play, Shuffle, SlidersHorizontal } from '../../luminaIcons';

import { musicSession, playAlbumNext, useCurrentMusicTrack } from '../music/musicSession';
import { setFavorite } from '../../api';
import type { AlbumTrack, TitleDetail, TitleSummary } from '../../types';
import { errorMessage, formatDuration } from '../../utils';
import { setAlbumQueue, shuffled, trackLabel } from './albumQueue';
import { GalleryArt } from './GalleryArt';
import { AlbumFileQuality, audioBitrate, audioCodec, fileQualityLabel } from './MusicFileQuality';
import { cardColour, countNoun, type GalleryTheme, readableAccent, safeColour } from './galleryModel';
import { useMediaQuery } from './WallGrid';
import './music.css';
import { MusicEnrichment, MusicVideoRail } from '../music/MusicExtras';
import { MusicEditions } from '../music/MusicEditions';
import { MusicTrackEditor } from '../music/MusicTrackEditor';
import { MusicMixButton } from '../music/MusicMix';
import { useMusicRework } from '../music/useMusicRework';

const COVER_SIZES = '(max-width: 899px) 380px, 420px';
const galleryTheme = (): GalleryTheme => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');

export type AlbumPageProps = {
  /** Paints at once: the clicked card's summary, or the cached detail. */
  summary: TitleSummary;
  /** The album's detail with its tracks; null until it arrives. */
  detail: TitleDetail | null;
  headingRef: Ref<HTMLHeadingElement>;
  backLabel: string;
  onBack: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onOpenTitle: (title: TitleSummary) => void;
  onPlay: (itemId: string, startSeconds?: number) => void;
  onPatch: (update: (current: TitleDetail) => TitleDetail) => void;
  canEdit?: boolean;
  onEdit?: (id: string) => void;
  onRefreshed?: () => void;
  onWatchVideo?: (url: string, itemId?: string) => void;
  user?: { id?: string; role: string; can_edit_details?: boolean };
};

/** "48 min", "1 h 12 min": an album's length. */
export function albumLength(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  return minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min`;
}

/** The track to resume: the one last played that is started and not finished. */
export function resumeTrack(tracks: readonly AlbumTrack[]): AlbumTrack | null {
  return tracks
    .filter((track) => track.user_data.position_seconds > 0 && !track.user_data.played)
    .reduce<AlbumTrack | null>((best, track) => (!best || (track.user_data.last_watched_at ?? '') > (best.user_data.last_watched_at ?? '') ? track : best), null);
}

/** Seconds left on a started track, or null when it is not started, is finished, or has no known length. */
function secondsLeft(track: AlbumTrack): number | null {
  const { played, position_seconds: position } = track.user_data;
  return played || position <= 0 || !track.duration_seconds ? null : Math.max(0, track.duration_seconds - position);
}

/** "Play 4. Song, by Guest, 3:01, played" or "…, 12 minutes left". */
export function trackButtonLabel(track: AlbumTrack): string {
  const left = secondsLeft(track);
  const minutes = left === null ? 0 : Math.round(left / 60);
  const state = track.user_data.played ? 'played'
    : left === null ? null
      : left < 60 ? 'less than a minute left' : `${minutes} minute${minutes === 1 ? '' : 's'} left`;
  return [`Play ${trackLabel(track)}`, track.artist ? `by ${track.artist}` : null, track.duration_seconds ? formatDuration(track.duration_seconds) : null, state, track.audio_quality ? fileQualityLabel(track.audio_quality) : null].filter(Boolean).join(', ');
}

/** The album's discs in served order; a track with no disc is its own group. */
function byDisc(tracks: readonly AlbumTrack[]): Array<[number | null, AlbumTrack[]]> {
  const discs = new Map<number | null, AlbumTrack[]>();
  for (const track of tracks) discs.set(track.disc ?? null, [...(discs.get(track.disc ?? null) ?? []), track]);
  return [...discs];
}

/** The artist link's target: enough of a summary for the artist page to paint its name at once. */
function artistOf(album: TitleSummary): TitleSummary {
  return { id: album.parent_id as string, type: 'artist', name: album.artist_name as string, genres: [], added_at: album.added_at, user_data: { played: false, is_favorite: false, position_seconds: 0 } };
}

function TrackRow({ track, current, onPlay }: { current: boolean; track: AlbumTrack; onPlay: (track: AlbumTrack) => void }) {
  const left = secondsLeft(track);
  const percent = left === null ? 0 : Math.max(4, Math.min(100, (track.user_data.position_seconds / (track.duration_seconds as number)) * 100));
  const time = left !== null ? (left < 60 ? '<1 min left' : `${Math.round(left / 60)} min left`) : track.duration_seconds ? formatDuration(track.duration_seconds) : '';
  return (
    <button aria-current={current || undefined} aria-label={trackButtonLabel(track)} className={`g-track${track.audio_quality ? ' has-file-quality' : ''}`} data-focus-item onClick={() => onPlay(track)} type="button">
      <span aria-hidden="true" className="g-track-number"><span className="g-track-index">{track.number == null ? '–' : String(track.number).padStart(2, '0')}</span><Play className="g-track-glyph" /></span>
      <span aria-hidden="true" className="g-track-name">
        <span className="g-track-title">{current ? <strong>{track.name}</strong> : track.name}</span>
        {track.artist ? <span className="g-label">{track.artist}</span> : null}
      </span>
      {track.audio_quality ? <span aria-hidden="true" className="g-track-file-quality"><span>{track.audio_quality.codec ? audioCodec(track.audio_quality.codec) : 'Format unavailable'}{track.audio_quality.bit_depth ? ` · ${track.audio_quality.bit_depth}-bit` : ''}{track.audio_quality.sample_rate ? ` / ${track.audio_quality.sample_rate / 1000} kHz` : ''}</span><span>{audioBitrate(track.audio_quality.bitrate_kbps)}</span></span> : null}
      <span aria-hidden="true" className="g-track-duration">{track.user_data.played ? <Check /> : null}{time}</span>
      {left !== null ? <span aria-hidden="true" className="g-track-progress"><span style={{ width: `${percent}%` }} /></span> : null}
    </button>
  );
}

/** The rows are one focus column: Up and Down between rows, Left back to the actions. */
function Tracklist({ tracks, onPlay, enabled, owner }: { owner?: string; tracks: AlbumTrack[]; onPlay: (track: AlbumTrack) => void; enabled: boolean }) {
  const current = useCurrentMusicTrack(owner);
  const list = useRef<HTMLDivElement>(null);
  const restored = useRef(false);
  // The title page focuses its heading after detail loads. Restore once, never on auto-advance.
  useEffect(() => {
    if (!current || restored.current) return;
    const frame = requestAnimationFrame(() => {
      restored.current = true;
      const active = document.activeElement;
      if (active === document.body || active === list.current?.closest('.g-album-page')?.querySelector('h1')) {
        list.current?.querySelector<HTMLButtonElement>('button[aria-current="true"]')?.focus();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [current]);
  const discs = byDisc(tracks);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('.g-track')];
    const index = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    event.stopPropagation(); // the page's own arrow handling would move again
    const play = event.currentTarget.closest('.g-album-layout')?.querySelector<HTMLElement>('.g-album-play');
    const target = event.key === 'ArrowDown' ? rows[index + 1] : event.key === 'ArrowUp' ? rows[index - 1] ?? play : event.key === 'ArrowLeft' ? play : null;
    target?.focus();
  };
  return (
    <div ref={list} className="g-tracklist" onKeyDown={onKeyDown}>
      {discs.map(([disc, rows]) => (
        <div key={disc ?? 'none'}>
          {discs.length > 1 ? <h2 className="g-label g-disc">Disc {disc ?? '–'}</h2> : null}
          <ol>{rows.map((track) => <li className="music-mix-track-row" key={track.item_id}><TrackRow current={current === track.item_id} onPlay={onPlay} track={track} /><MusicMixButton enabled={enabled} id={track.item_id} kind="track" name={track.name} /></li>)}</ol>
        </div>
      ))}
    </div>
  );
}

function ReleaseDetails({ detail }: { detail: TitleDetail }) {
  const music = detail.music;
  const facts = [
    ['Release type', music?.release_type], ['Edition', music?.edition], ['Label', music?.label],
    ['Catalogue number', music?.catalogue_number], ['Country', music?.country], ['Original year', music?.original_year],
  ].filter((entry): entry is [string, string | number] => entry[1] !== null && entry[1] !== undefined && entry[1] !== '');
  if (!facts.length && !music?.styles.length && !music?.mood.length) return null;
  return <section aria-labelledby="album-release-details" className="soundstage-album-section"><h2 id="album-release-details">Release details</h2><dl className="soundstage-release-facts">
    {facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
    {music?.styles.length ? <div><dt>Styles</dt><dd>{music.styles.join(' · ')}</dd></div> : null}
    {music?.mood.length ? <div><dt>Mood</dt><dd>{music.mood.join(' · ')}</dd></div> : null}
  </dl></section>;
}

function AlbumCredits({ detail }: { detail: TitleDetail }) {
  const credits = detail.music?.credits ?? [];
  if (!credits.length) return null;
  return <section aria-labelledby="album-credits" className="soundstage-album-section"><h2 id="album-credits">Credits</h2><ul className="soundstage-credits">{credits.map((credit, index) => <li key={`${credit.name}-${credit.role}-${index}`}><strong>{credit.name}</strong><span>{[credit.role, credit.instrument].filter(Boolean).join(' · ')}</span></li>)}</ul></section>;
}

export function AlbumPage({ summary, detail, headingRef, backLabel, onBack, onKeyDown, onOpenTitle, onPlay, onPatch, canEdit = false, onEdit, onRefreshed, onWatchVideo, user }: AlbumPageProps) {
  const mixEnabled = useMusicRework(user?.id);
  const phone = useMediaQuery('(max-width: 599px)');
  const [notice, setNotice] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const addNext = async () => {
    if (!user?.id || !tracks?.length || adding) return;
    setAdding(true);
    setNotice(null);
    try {
      await playAlbumNext(user.id, tracks.map(track => track.item_id));
      setNotice('Album queued next.');
    } catch (error) {
      setNotice(errorMessage(error, 'Could not queue this album.'));
    } finally {
      setAdding(false);
    }
  };
  const [managingTracks, setManagingTracks] = useState(false);
  const album = detail ?? summary;
  const tracks = detail?.tracks ?? null;
  const resume = tracks ? resumeTrack(tracks) : null;
  const length = tracks?.reduce((sum, track) => sum + (track.duration_seconds ?? 0), 0) ?? 0;
  const count = tracks?.length ?? album.child_count ?? null;
  const kicker = ['Album', count === null ? null : countNoun(count, ['track', 'tracks']), length ? albumLength(length) : null].filter(Boolean).join(' · ');
  const favorite = album.user_data.is_favorite;
  const playable = Boolean(tracks?.length);
  const artist = album.artist_name ?? null;
  const linked = Boolean(artist && album.parent_id && artist.toLowerCase() !== 'various artists');

  /** Plays a track with the album order queued, so a stored shuffle of this album no longer applies. */
  const play = (track: AlbumTrack, order: readonly AlbumTrack[] = tracks ?? [], startSeconds?: number) => {
    const current = musicSession();
    const sameOrder = current.queue.length === order.length && current.queue.every((item, i) => item.id === order[i].item_id)
      && current.sharedEntries.every(entry => entry.kind === 'track' && !entry.provenance);
    if (user?.id && current.owner === user.id && !sameOrder && (current.queue.length || current.sharedEntries.length)
      && !window.confirm('Replace your current queue with this album? You’ll lose any queue edits. Choose Cancel to keep them and use Play next.')) return;
    setAlbumQueue(album.id, order);
    if (startSeconds === undefined) onPlay(track.item_id);
    else onPlay(track.item_id, startSeconds);
  };
  const shuffle = () => {
    if (!tracks?.length) return;
    const order = shuffled(tracks);
    play(order[0], order);
  };
  const toggleFavorite = async () => {
    try {
      await setFavorite(album.id, !favorite);
      onPatch((current) => ({ ...current, user_data: { ...current.user_data, is_favorite: !favorite } }));
      setNotice(null);
    } catch (error) {
      setNotice(errorMessage(error, 'Lumina could not update your favorites. Try again.'));
    }
  };
  const openArtist = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; // new tab or window: the browser's
    event.preventDefault();
    onOpenTitle(artistOf(album));
  };

  return (
    <div className={`gallery g-album-page soundstage-album${phone ? ' is-phone' : ''}`} onKeyDown={onKeyDown} style={{ '--music-cover-colour': safeColour(album.poster?.dominant) ?? 'var(--g-paper-2)', '--g-accent': readableAccent(safeColour(album.poster?.accent) ?? safeColour(album.poster?.dominant), galleryTheme()) } as CSSProperties}>
      <button aria-label={`Back to ${backLabel}`} className="g-back g-label" data-focus-item onClick={onBack} type="button"><ChevronLeft aria-hidden="true" /> {backLabel}</button>
      <div className="g-album-layout">
        <aside aria-label="Album details" className="g-album-cover">
          <GalleryArt alt="" art={album.poster} card={{ name: album.name, year: album.year }} colour={cardColour(album, 'square')} kind="square" priority={1} sizes={COVER_SIZES} />
          <div className="g-album-body">
            <div className="g-album-heading"><h1 className="g-album-title" ref={headingRef} tabIndex={-1}>{album.name}</h1>{album.year ? <span className="g-album-year">{album.year}</span> : null}</div>
            <p className="g-label">{kicker}</p>
            {artist ? <p className="g-album-artist">by {linked ? <a data-focus-item href={`/title/${encodeURIComponent(album.parent_id as string)}`} onClick={openArtist}>{artist}</a> : artist}</p> : null}
            {album.genres.length ? <p className="g-label">{album.genres.slice(0, 3).join(' · ')}</p> : null}
            {album.audio_quality ? <AlbumFileQuality label={`File details for ${album.name}`} quality={album.audio_quality} /> : null}
            <div className="g-album-actions" data-focus-row>
              <button className="g-button is-primary g-button-text g-album-play" data-focus-item disabled={!playable} onClick={() => {
                if (!tracks?.length) return;
                if (resume) play(resume, tracks, resume.user_data.position_seconds);
                else play(tracks[0]);
              }} type="button">
                <Play aria-hidden="true" /> <span>{resume ? `Resume · ${trackLabel(resume)}` : user?.id ? 'Play album' : 'Play'}</span>
              </button>
              {user?.id ? <button className="g-button g-button-text" data-focus-item disabled={!playable || adding} onClick={() => void addNext()} type="button">Play next</button> : null}
              {phone
                ? <button aria-label="Shuffle" className="g-icon-button" data-focus-item disabled={!playable} onClick={shuffle} type="button"><Shuffle aria-hidden="true" /></button>
                : <button className="g-button g-button-text" data-focus-item disabled={!playable} onClick={shuffle} type="button"><Shuffle aria-hidden="true" /> Shuffle</button>}
              {phone
                ? <button aria-label="Favorite" aria-pressed={favorite} className="g-icon-button" data-focus-item disabled={!detail} onClick={() => void toggleFavorite()} type="button"><Heart aria-hidden="true" fill={favorite ? 'currentColor' : 'none'} /></button>
                : <button aria-pressed={favorite} className="g-button g-button-text" data-focus-item disabled={!detail} onClick={() => void toggleFavorite()} type="button"><Heart aria-hidden="true" fill={favorite ? 'currentColor' : 'none'} /> Favorite</button>}
              <MusicMixButton enabled={mixEnabled} id={album.id} kind="album" name={album.name} />
              {canEdit && onEdit ? <button className="g-text-button" data-focus-item onClick={() => onEdit(album.id)} type="button"><Pencil aria-hidden="true" /> Edit details</button> : null}
              {canEdit ? <button className="g-text-button" data-focus-item disabled={!detail} onClick={() => setManagingTracks(true)} type="button"><SlidersHorizontal aria-hidden="true" /> Manage tracks</button> : null}
            </div>
            {album.overview ? <div className="music-biography"><p aria-hidden="true" className="music-biography-preview">{album.overview}</p><details><summary>About this album</summary><p>{album.overview}</p></details></div> : null}
            {notice ? <p className="g-album-note" role="alert">{notice}</p> : null}
          </div>
        </aside>
        <div className="g-album-content">
          <section aria-label={`${album.name} track list`} className="g-album-track-panel">
            <h2 className="g-chapter">Tracks{count === null ? null : <span className="g-label">{count}</span>}</h2>
            {tracks === null ? null : tracks.length ? <Tracklist owner={user?.id} enabled={mixEnabled} onPlay={play} tracks={tracks} /> : <p className="g-album-note">These tracks are not available right now.</p>}
          </section>
          <div className="g-album-extra-panel">
            {detail ? <div className="soundstage-album-sections"><ReleaseDetails detail={detail} /><AlbumCredits detail={detail} /><MusicEditions albumId={detail.id} canEdit={canEdit} identified={Boolean(detail.music?.release_group_id)} onOpenTitle={onOpenTitle} onRefreshed={onRefreshed} /></div> : null}
            <MusicVideoRail hideEmpty id={album.id} onWatch={onWatchVideo} />
            <MusicEnrichment canEdit={canEdit} id={album.id} onRefreshed={onRefreshed} />
          </div>
          </div>
      </div>
      <MusicTrackEditor albumId={album.id} albumName={album.name} onClose={() => setManagingTracks(false)} onRefreshed={onRefreshed} open={managingTracks} user={user ?? { role: 'viewer', can_edit_details: canEdit }} />
    </div>
  );
}
