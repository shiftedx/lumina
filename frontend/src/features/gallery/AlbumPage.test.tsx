import { createRef } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { albumDetail, albumSummary, albumTrack, userData } from '../../test/galleryFixtures';
import type { TitleDetail } from '../../types';

const api = vi.hoisted(() => ({
  setFavorite: vi.fn(), getMusicVideos: vi.fn(), getMusicEnrichment: vi.fn(), getMusicQueue: vi.fn(), getMusicTrackMetadata: vi.fn(), listTitles: vi.fn(),
  getMusicEditions: vi.fn(), identifyMusic: vi.fn(),
  previewMusicWriteback: vi.fn(), applyMusicWriteback: vi.fn(), listMusicFileBackups: vi.fn(), restoreMusicFile: vi.fn(), editMusicTracks: vi.fn(), undoMusicEdit: vi.fn(),
}));
vi.mock('../../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../api')>()), ...api }));
const { AlbumPage } = await import('./AlbumPage');
const { albumQueue, clearAlbumQueue } = await import('./albumQueue');
const { resetImageLoader } = await import('./imageLoader');

function albumPage(detail: TitleDetail | null, overrides: Record<string, unknown> = {}) {
  const props = {
    summary: albumSummary(), detail, headingRef: createRef<HTMLHeadingElement>(), backLabel: 'Music', onBack: vi.fn(), onKeyDown: vi.fn(),
    onOpenTitle: vi.fn(), onPlay: vi.fn(), onPatch: vi.fn(), ...overrides,
  };
  return { ...render(<AlbumPage {...props} />), props };
}

beforeEach(() => {
  clearAlbumQueue(); resetImageLoader();
  api.getMusicVideos.mockResolvedValue({ items: [], refreshing: false, error: null });
  api.getMusicEnrichment.mockResolvedValue({ refreshing: false, identified: true, error: null, candidates: [] });
  api.getMusicQueue.mockResolvedValue([]);
  api.getMusicTrackMetadata.mockResolvedValue({ fields: {}, overridden: [] });
  api.listTitles.mockResolvedValue({ items: [], next_cursor: null, total: 0, start_index: 0 });
  api.getMusicEditions.mockResolvedValue({ owned: [], items: [], next_offset: null, refreshing: false, error: null });
  api.identifyMusic.mockResolvedValue({ queued: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  delete (window as { matchMedia?: unknown }).matchMedia;
});

describe('AlbumPage', () => {
  it('keeps a queue on cancel and offers Play next without replacing it', async () => {
    const session = await import('../music/musicSession');
    vi.spyOn(session, 'requiresMusicQueueReplacementConfirmation').mockReturnValue(true);
    vi.spyOn(session, 'useCurrentMusicTrack').mockReturnValue(albumTrack(2).item_id);
    const next = vi.spyOn(session, 'playAlbumNext').mockResolvedValue();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const tracks = [albumTrack(1), albumTrack(2)];
    const { props } = albumPage(albumDetail(albumSummary(), tracks), { user: { id: 'member', role: 'member' } });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { current: true, name: /Song 2/ })));
    const play = screen.getByRole('button', { name: 'Play album' });
    await userEvent.click(play);
    expect(session.requiresMusicQueueReplacementConfirmation).toHaveBeenCalledWith('member');
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/queue edits/));
    await userEvent.click(screen.getByRole('button', { name: 'Play next' }));
    expect(next).toHaveBeenCalledWith('member', tracks.map(track => track.item_id));
    expect(props.onPlay).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { current: true, name: /Song 2/ })).toBeTruthy();
    confirm.mockReturnValue(true);
    await userEvent.click(play);
    expect(props.onPlay).toHaveBeenCalledWith(tracks[0].item_id);
  });

  it('sets the kicker, the artist link and the tracklist in order, grouped by disc', async () => {
    const tracks = [
      albumTrack(1, { duration_seconds: 1500 }), albumTrack(2, { duration_seconds: 1380 }),
      albumTrack(1, { item_id: 'track-d2', disc: 2, name: 'Closing', duration_seconds: 1440 }),
    ];
    const { container, props } = albumPage(albumDetail(albumSummary('album-1', { genres: ['Folk', 'Pop', 'Jazz', 'Rock'] }), tracks));
    expect(screen.getByText('Album · 3 tracks · 1 h 12 min')).toBeTruthy();
    expect(screen.getByText('2019')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Album One' })).toBeTruthy();
    expect(screen.getByText('Folk · Pop · Jazz')).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent).filter((text) => text?.startsWith('Disc'))).toEqual(['Disc 1', 'Disc 2']);
    expect(screen.getAllByRole('button', { name: /^Play \d/ }).map((row) => row.getAttribute('aria-label'))).toEqual(['Play 1. Song 1, 25:00', 'Play 2. Song 2, 23:00', 'Play 1. Closing, 24:00']);
    expect(container.querySelector('.g-album-cover .g-art-square')).not.toBeNull();
    await userEvent.click(screen.getByRole('link', { name: 'Artist A' }));
    expect(props.onOpenTitle).toHaveBeenCalledWith(expect.objectContaining({ id: 'artist-1', type: 'artist', name: 'Artist A' }));
  });

  it('marks played and in-progress tracks in words and resumes the latest one from its saved position', async () => {
    const onPlay = vi.fn();
    const tracks = [
      albumTrack(1, { user_data: userData({ played: true }) }),
      albumTrack(2, { duration_seconds: 900, user_data: userData({ position_seconds: 180, last_watched_at: '2026-09-01T10:00:00' }) }),
      albumTrack(3, { duration_seconds: 200, user_data: userData({ position_seconds: 170, last_watched_at: '2026-09-02T10:00:00' }) }),
      albumTrack(4, { number: null, name: 'Hidden', duration_seconds: 60 }),
    ];
    const { container } = albumPage(albumDetail(albumSummary(), tracks), { onPlay });
    expect(screen.getByRole('button', { name: 'Play 1. Song 1, 3:01, played' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Play 2. Song 2, 15:00, 12 minutes left' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Play 3. Song 3, 3:20, less than a minute left' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Play Hidden, 1:00' })).toBeTruthy();
    expect(screen.getByText('12 min left')).toBeTruthy();
    expect(screen.getByText('<1 min left')).toBeTruthy();
    expect(screen.getByText('–')).toBeTruthy();
    expect(container.querySelectorAll('.g-track-progress')).toHaveLength(2);
    expect(container.querySelectorAll('.g-track-duration svg')).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Resume · 3. Song 3' }));
    expect(onPlay).toHaveBeenLastCalledWith('track-3', 170);
    onPlay.mockClear();
    await userEvent.click(screen.getByRole('button', { name: 'Play 3. Song 3, 3:20, less than a minute left' }));
    expect(onPlay).toHaveBeenLastCalledWith('track-3');
  });

  it('plays a row with the album order queued, and Shuffle stores a shuffled order and plays its first', async () => {
    const onPlay = vi.fn();
    albumPage(albumDetail(), { onPlay });
    await userEvent.click(screen.getByRole('button', { name: /^Play 2\. Song 2/ }));
    expect(onPlay).toHaveBeenLastCalledWith('track-2');
    expect(albumQueue()).toMatchObject({ albumId: 'album-1', order: ['track-1', 'track-2', 'track-3'] });
    vi.spyOn(crypto, 'getRandomValues').mockImplementation((array) => { (array as Uint32Array)[0] = 0; return array; });
    await userEvent.click(screen.getByRole('button', { name: 'Shuffle' }));
    expect(albumQueue()?.order).toEqual(['track-2', 'track-3', 'track-1']);
    expect(onPlay).toHaveBeenLastCalledWith('track-2');
    await userEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(onPlay).toHaveBeenLastCalledWith('track-1');
    expect(albumQueue()?.order).toEqual(['track-1', 'track-2', 'track-3']);
  });

  it('links no artist for Various Artists, and shows each differing track artist', () => {
    albumPage(albumDetail(albumSummary('album-1', { artist_name: 'Various Artists' }), [albumTrack(1, { artist: 'Singer B' })]));
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('by Various Artists')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Play 1. Song 1, by Singer B, 3:01' })).toBeTruthy();
    expect(screen.getByText('Singer B')).toBeTruthy();
  });

  it('says when every track is missing and disables Play and Shuffle', () => {
    albumPage(albumDetail(albumSummary(), []));
    expect(screen.getByText('These tracks are not available right now.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Play' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Shuffle' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('paints the summary before the detail, then toggles Favorite through the page’s patch', async () => {
    const first = albumPage(null);
    expect(screen.getByRole('heading', { level: 1, name: 'Album One' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Play \d/ })).toBeNull();
    expect((screen.getByRole('button', { name: 'Favorite' }) as HTMLButtonElement).disabled).toBe(true);
    first.unmount();
    api.setFavorite.mockResolvedValue(undefined);
    const { props } = albumPage(albumDetail());
    const favorite = screen.getByRole('button', { name: 'Favorite' });
    expect(favorite.getAttribute('aria-pressed')).toBe('false');
    await userEvent.click(favorite);
    expect(api.setFavorite).toHaveBeenCalledWith('album-1', true);
    const update = props.onPatch.mock.calls[0][0] as (current: TitleDetail) => TitleDetail;
    expect(update(albumDetail()).user_data.is_favorite).toBe(true);
  });

  it('lays out for a phone: one column, icon Shuffle and Favorite with their names', () => {
    window.matchMedia = vi.fn((query: string) => ({ matches: query === '(max-width: 599px)', addEventListener: vi.fn(), removeEventListener: vi.fn() })) as unknown as typeof window.matchMedia;
    const { container } = albumPage(albumDetail());
    expect(container.querySelector('.g-album-page.is-phone')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Shuffle' }).classList.contains('g-icon-button')).toBe(true);
    expect(screen.getByRole('button', { name: 'Favorite' }).classList.contains('g-icon-button')).toBe(true);
  });

  it('moves between rows with Up and Down, and Left reaches Play', () => {
    albumPage(albumDetail());
    const rows = screen.getAllByRole('button', { name: /^Play \d/ });
    rows[0].focus();
    fireEvent.keyDown(rows[0], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(rows[1]);
    fireEvent.keyDown(rows[1], { key: 'ArrowUp' });
    expect(document.activeElement).toBe(rows[0]);
    fireEvent.keyDown(rows[0], { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Play' }));
  });

  it('presents release context, credits, editions, videos and the two editing paths', async () => {
    api.getMusicVideos.mockResolvedValue({ items: [{ id: 'video-1', title: 'Studio performance', url: 'https://video.example/watch', thumbnail_url: null, uploader: 'Artist A', duration: 240, performance: 'official', association: 'recording', item_id: 'saved-video-1' }], refreshing: false, error: null });
    const onEdit = vi.fn();
    const onWatchVideo = vi.fn();
    api.getMusicEditions.mockResolvedValue({
      owned: [albumSummary('owned-expanded', { name: 'Album One Expanded', artist_name: 'Artist A', year: 2021 })],
      items: [{ id: '11111111-2222-4333-8444-555555555555', name: 'Album One Japanese pressing', date: '2021-03-05', country: 'JP', edition: 'Expanded', label: 'Night Records' }],
      next_offset: null, refreshing: false, error: null,
    });
    const detail = albumDetail(albumSummary('album-1', { overview: 'Recorded in a quiet room.' }), undefined, { music: {
      release_type: 'album', edition: 'Deluxe', label: 'Night Records', catalogue_number: 'NR-42', country: 'US', original_year: 2018,
      origin: null, active_since: null, active_until: null, styles: ['Chamber folk'], mood: ['Reflective'], identified: true, candidates: [],
      credits: [{ name: 'Mira Lane', role: 'Producer', instrument: null }], release_group_id: 'group-1',
      discography: [{ id: 'edition-1', name: 'Album One Expanded', year: '2021', type: 'Album' }],
    } });
    albumPage(detail, { canEdit: true, onEdit, onWatchVideo, user: { id: 'owner', role: 'admin', can_edit_details: true } });
    const about = screen.getByText('About this album');
    await userEvent.click(about);
    expect(about.parentElement?.hasAttribute('open')).toBe(true);
    expect(about.parentElement?.textContent).toContain('Recorded in a quiet room.');
    expect(screen.getByRole('heading', { name: 'Release details' })).toBeTruthy();
    expect(screen.getByText('Night Records')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Credits' })).toBeTruthy();
    expect(screen.getByText('Mira Lane')).toBeTruthy();
    expect(screen.getByText('Editions & releases').closest('details')?.open).toBe(false);
    expect(api.getMusicEditions).not.toHaveBeenCalled();
    await userEvent.click(screen.getByText('Editions & releases'));
    expect(await screen.findByRole('button', { name: /Album One Expanded/ })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open Album One Japanese pressing release/ }).getAttribute('href')).toBe('https://musicbrainz.org/release/11111111-2222-4333-8444-555555555555');
    expect(api.getMusicVideos).toHaveBeenCalledWith('album-1', 'title');
    await userEvent.click(await screen.findByRole('link', { name: /Studio performance/ }));
    expect(onWatchVideo).toHaveBeenCalledWith('https://video.example/watch', 'saved-video-1');
    await userEvent.click(screen.getByRole('button', { name: 'Edit details' }));
    expect(onEdit).toHaveBeenCalledWith('album-1');
    await userEvent.click(screen.getByRole('button', { name: 'Manage tracks' }));
    expect(screen.getByRole('dialog', { name: 'Manage tracks' })).toBeTruthy();
    expect(api.getMusicQueue).toHaveBeenCalledWith({ title_id: 'album-1' });
  });
});

it('shows album file quality and per-track resolution without changing track playback', async () => {
  const track = albumTrack(1, { audio_quality: { codec: 'flac', bit_depth: 24, sample_rate: 96000, bitrate_kbps: 1842 } });
  const detail = albumDetail(albumSummary('quality-album', { audio_quality: { track_count: 1, codecs: ['flac'], bit_depths: [24], sample_rates: [96000], bitrate_kbps: 1842, formats_complete: true } }), [track]);
  const { props } = albumPage(detail);
  const disclosure = screen.getAllByText('FLAC · 24-bit / 96 kHz').find((element) => element.closest('summary'))!.closest('summary')!;
  await userEvent.click(disclosure);
  expect(disclosure.parentElement?.hasAttribute('open')).toBe(true);
  expect(disclosure.textContent).toContain('1,842 kbps');
  expect(screen.getByText('Average bitrate')).toBeTruthy();
  expect(screen.getByText(/These are source-file facts; playback output may differ/)).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: /Play 1\. Song 1.*FLAC.*24-bit.*96 kHz.*1,842 kbps/ }));
  expect(props.onPlay).toHaveBeenCalledWith('track-1');
});
