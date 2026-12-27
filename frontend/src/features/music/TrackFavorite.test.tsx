import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { applyMusicFavoriteMutation, applyMusicSharedSnapshot, beginMusicFavoriteMutation, currentMusicFavorite, musicSession, setMusicOwner } from './musicPlayerSession';
import type { MusicTrack } from './musicTypes';
import { TrackFavorite } from './TrackFavorite';

const api = vi.hoisted(() => ({ setFavorite: vi.fn() }));
vi.mock('../../api', async (original) => ({ ...(await original<typeof import('../../api')>()), setFavorite: api.setFavorite }));

const track = (patch: Partial<MusicTrack> = {}): MusicTrack => ({
  id: 'track-1', title: 'Meridian', artist: 'Vale Trio', album_artist: 'Vale Trio', album: 'Low Orbit', album_id: 'album-1', artist_id: 'artist-1',
  number: 1, disc: 1, duration: 180, artwork_url: null, audio_url: '/api/music/tracks/track-1/audio', codec: 'aac', sample_rate: 44_100,
  bit_depth: null, channels: 2, gain_db: null, genres: [], edited: false, ...patch,
});

describe('TrackFavorite', () => {
  beforeEach(() => {
    setMusicOwner(null);
    api.setFavorite.mockReset().mockResolvedValue(undefined);
  });

  it('uses the room track payload and toggles the member favorite without a read request', async () => {
    const user = userEvent.setup();
    render(<TrackFavorite track={track()} />);
    const control = screen.getByRole('button', { name: 'Add Meridian to favorites' });
    expect(control.getAttribute('aria-pressed')).toBe('false');
    await user.click(control);
    expect(api.setFavorite).toHaveBeenCalledWith('track-1', true);
    expect(control.getAttribute('aria-pressed')).toBe('true');
    expect(control.className).toContain('g-icon-button');
    expect(control.querySelector('use')?.getAttribute('href')).toContain('#lumina-favorite-solid');
  });

  it('restores the supplied state when the member mutation fails', async () => {
    api.setFavorite.mockRejectedValueOnce(new Error('offline'));
    const user = userEvent.setup();
    render(<TrackFavorite track={track({ is_favorite: true })} />);
    const control = screen.getByRole('button', { name: 'Remove Meridian from favorites' });
    await user.click(control);
    expect(api.setFavorite).toHaveBeenCalledWith('track-1', false);
    await waitFor(() => expect(control.getAttribute('aria-pressed')).toBe('true'));
    expect(screen.getByRole('status').textContent).toContain('Favorite could not be updated');
  });

  it('updates every queued duplicate only for the account that accepted the mutation', () => {
    setMusicOwner('member-a');
    applyMusicSharedSnapshot({ revision: 1, queue: [track(), track(), track({ id: 'track-2' })], current_index: 0, position_seconds: 0,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
    const mutation = beginMusicFavoriteMutation();

    expect(applyMusicFavoriteMutation(mutation, 'track-1', true)).toBe(true);
    expect(musicSession().queue.map((entry) => entry.is_favorite)).toEqual([true, true, undefined]);

    setMusicOwner('member-b');
    applyMusicSharedSnapshot({ revision: 1, queue: [track()], current_index: 0, position_seconds: 0,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
    expect(applyMusicFavoriteMutation(mutation, 'track-1', true)).toBe(false);
    expect(currentMusicFavorite('track-1')).toBeUndefined();
  });
});
