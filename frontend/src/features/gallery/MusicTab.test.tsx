import { chooseSelect } from '../../test/selectChoice';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as api from '../../api';
import { albumSummary, artistSummary, librarySections, stillItem, titlePage } from '../../test/galleryFixtures';
import type { LibrarySections } from '../../types';
import { resetImageLoader } from './imageLoader';
import { MusicTab, parseMusicState, serializeMusicState } from './MusicTab';
import { forgetWallStores } from './wallPages';

function tab(state = '', sections: LibrarySections | null = librarySections(), options: Partial<Pick<React.ComponentProps<typeof MusicTab>, 'preferredView' | 'onBrowseViewChange'>> = {}) {
  const onWallChange = vi.fn();
  const onPlay = vi.fn();
  render(<MusicTab canDelete={() => false} onItemChanged={vi.fn()} onOpen={vi.fn()} onPlay={onPlay} onWallChange={onWallChange} sections={sections} state={state} {...options} />);
  return { onWallChange, onPlay };
}

beforeEach(() => {
  forgetWallStores();
  resetImageLoader();
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
  vi.spyOn(api, 'listRecentlyPlayedAlbums').mockResolvedValue({ items: [] });
});
afterEach(() => vi.restoreAllMocks());

describe('MusicTab', () => {
  it('opens Music on Artists first, with Albums second and explicit navigation available', async () => {
    vi.spyOn(api, 'listTitles').mockResolvedValue(titlePage([artistSummary()], { total: 1 }));
    vi.spyOn(api, 'listLibrary').mockResolvedValue({ items: [], next_cursor: null });
    tab();
    expect(screen.getByRole('heading', { level: 1, name: 'Music' })).toBeTruthy();
    expect(screen.getByText(/^110 albums · 108 artists/)).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Show' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Artists' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(screen.getByRole('group', { name: 'Show' })).getAllByRole('button').map((button) => button.textContent)).toEqual(['Artists', 'Albums']);
    expect(await screen.findByRole('button', { name: 'Artist A, 4 albums' })).toBeTruthy();
  });

  it('switches views through the address, keeping each view’s own wall keys', async () => {
    const list = vi.spyOn(api, 'listTitles').mockResolvedValue(titlePage([], { total: 0 }));
    vi.spyOn(api, 'listLibrary').mockResolvedValue({ items: [], next_cursor: null });
    const { onWallChange } = tab('view=artists&sort=created');
    expect(screen.getByRole('button', { name: 'Artists' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('110 albums · 108 artists · Sorted by recently added')).toBeTruthy();
    expect(list.mock.calls[0][0]).toMatchObject({ type: 'artist', sort: 'created' });
    expect(await screen.findByText('No artists yet')).toBeTruthy();
    chooseSelect(screen.getByRole('combobox', { name: 'Sort' }), 'Title A–Z');
    expect(onWallChange).toHaveBeenLastCalledWith('view=artists');
    await userEvent.click(screen.getByRole('button', { name: 'Albums' }));
    expect(onWallChange).toHaveBeenLastCalledWith('view=albums');
    await userEvent.click(screen.getByRole('button', { name: 'Saved audio' }));
    expect(onWallChange).toHaveBeenLastCalledWith('view=saved');
  });

  it('drops an unknown view and keeps Saved audio reachable without fetching empty shelves', () => {
    expect(parseMusicState('view=bogus&sort=year')).toEqual({ view: 'artists', wall: 'sort=year', hasExplicitView: false });
    expect(parseMusicState(undefined)).toEqual({ view: 'artists', wall: '', hasExplicitView: false });
    expect(serializeMusicState('artists', 'sort=created')).toBe('view=artists&sort=created');
    expect(serializeMusicState('albums', 'sort=year')).toBe('view=albums&sort=year');
    vi.spyOn(api, 'listTitles').mockResolvedValue(titlePage([], { total: 0 }));
    const library = vi.spyOn(api, 'listLibrary').mockResolvedValue({ items: [], next_cursor: null });
    tab('', librarySections({ saved_audio: 0 }));
    expect(screen.getByRole('button', { name: 'Saved audio' })).toBeTruthy();
    expect(screen.getByRole('searchbox', { name: 'Search music' })).toBeTruthy();
    expect(library).not.toHaveBeenCalled();
  });

  it('shows the newest 24 saved audio items on the Albums view, plays one, and See all opens the saved view', async () => {
    const saved = [stillItem('audio-1', { kind: 'audio', title: 'Harbor walk (audio)' })];
    const library = vi.spyOn(api, 'listLibrary').mockResolvedValue({ items: saved, next_cursor: null });
    vi.spyOn(api, 'listTitles').mockResolvedValue(titlePage([albumSummary()], { total: 1 }));
    const { onPlay, onWallChange } = tab('view=albums');
    await userEvent.click(await screen.findByRole('button', { name: /^Harbor walk \(audio\)/ }));
    expect(onPlay).toHaveBeenCalledWith(saved[0]);
    expect(library).toHaveBeenCalledWith({ kind: 'audio', sort: 'recent', limit: 24 });
    expect(screen.getByRole('heading', { level: 2, name: 'Saved audio' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'See all' }));
    expect(onWallChange).toHaveBeenLastCalledWith('view=saved');
  });

  it('shows the saved view as the square still wall under the Music masthead, and names only counts before the sort exists', () => {
    vi.spyOn(api, 'listLibrary').mockResolvedValue({ items: [], next_cursor: null });
    tab('view=saved');
    expect(screen.getByRole('heading', { level: 1, name: 'Music' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Saved audio' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('110 albums · 108 artists')).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 2, name: 'Saved audio' })).toBeNull();
  });

  it('shows a played single album only once in the catalog', async () => {
    const album = albumSummary('solo', { name: 'Solo record' });
    vi.mocked(api.listRecentlyPlayedAlbums).mockResolvedValue({ items: [album] });
    vi.spyOn(api, 'listTitles').mockResolvedValue(titlePage([album], { total: 1 }));
    tab('view=albums', librarySections({ albums: 1, saved_audio: 0 }));
    expect(await screen.findAllByRole('button', { name: /^Solo record/ })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Saved audio' })).toBeTruthy();
  });

  it('leads albums with real recently played and recently added shelves before the complete catalog', async () => {
    const played = Array.from({ length: 6 }, (_, index) => albumSummary(`played-${index}`, { name: `Played ${index}` }));
    const added = albumSummary('added-album', { name: 'Added album' });
    vi.spyOn(api, 'listRecentlyPlayedAlbums').mockResolvedValue({ items: played });
    vi.spyOn(api, 'listTitles').mockResolvedValue(titlePage([played[0], added], { total: 110 }));
    vi.spyOn(api, 'listLibrary').mockResolvedValue({ items: [], next_cursor: null });
    tab('view=albums');
    expect(await screen.findByRole('heading', { level: 2, name: 'Recently played' })).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Recently played' })).getAllByRole('button', { name: /^Played/ })).toHaveLength(6);
    expect(within(screen.getByRole('region', { name: 'Recently added' })).queryByText('Played 0')).toBeNull();
    expect(screen.getByRole('heading', { level: 2, name: 'Recently added' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'All albums' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'All albums' }).querySelector('.g-wall')).toBeTruthy();
    expect(api.listRecentlyPlayedAlbums).toHaveBeenCalledWith({ limit: 24 });
    expect(api.listTitles).toHaveBeenCalledWith({ type: 'album', sort: 'created', limit: 24 });
  });

  it('reports saved audio errors and retries without hiding the catalog', async () => {
    vi.spyOn(api, 'listTitles').mockResolvedValue(titlePage([], { total: 0 }));
    vi.spyOn(api, 'listLibrary').mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ items: [stillItem('saved', { kind: 'audio' })], next_cursor: null });
    tab('view=albums');
    expect(await screen.findByText('Saved audio could not be loaded.')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'All albums' })).toBeTruthy();
    await userEvent.click(within(screen.getByRole('region', { name: 'Saved audio' })).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: /^Harbor walk at dawn/ })).toBeTruthy();
  });

  it('honors a remembered Albums choice and keeps explicit addresses authoritative', async () => {
    const remembered = vi.fn();
    vi.spyOn(api, 'listTitles').mockResolvedValue(titlePage([], { total: 0 }));
    vi.spyOn(api, 'listLibrary').mockResolvedValue({ items: [], next_cursor: null });
    const first = tab('', librarySections(), { preferredView: 'albums', onBrowseViewChange: remembered });
    expect(screen.getByRole('button', { name: 'Albums' }).getAttribute('aria-pressed')).toBe('true');
    await userEvent.click(screen.getByRole('button', { name: 'Artists' }));
    expect(remembered).toHaveBeenCalledWith('artists');
    expect(first.onWallChange).toHaveBeenLastCalledWith('view=artists');
    forgetWallStores();
    tab('view=albums&sort=name', librarySections(), { preferredView: 'artists' });
    expect(screen.getAllByRole('button', { name: 'Albums' }).at(-1)?.getAttribute('aria-pressed')).toBe('true');
  });
});
