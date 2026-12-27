import { expect, test, type Page } from '@playwright/test';

import { mockGalleryWall } from './gallery-mock';
import { mockApi, signIn, user } from './lumina-mock';
import { mockMusic } from './music-mock';

const requestId = '11111111-1111-4111-8111-111111111111';
const track = {
  id: 'track-1', title: 'Song 1', artist: 'Artist A', album_artist: 'Artist A', album: 'Requested album',
  album_id: 'album-1', artist_id: 'artist-1', number: 1, disc: 1, duration: 30, artwork_url: null,
  audio_url: '/api/music/tracks/track-1/audio', codec: 'pcm_s16le', sample_rate: 8000, bit_depth: 16,
  channels: 1, gain_db: null, genres: ['Electronic'], edited: false,
};

async function mockRequestQueue(page: Page) {
  let imported = false;
  const snapshot = () => imported
    ? { revision: 2, queue: [track], current_index: 0, position_seconds: 0, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0,
      entries: [{ kind: 'acquisition', request_id: requestId, state: 'playable', name: 'Requested album', tracks: [track] }], entry_index: 0, unavailable_policy: 'wait' }
    : { revision: 1, queue: [], current_index: null, position_seconds: 0, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0,
      entries: [{ kind: 'acquisition', request_id: requestId, state: 'awaiting_import', name: 'Requested album', message: 'Waiting for library import' }], entry_index: 0, unavailable_policy: 'wait' };
  await page.route('**/api/me/music-session', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(snapshot()) }));
  return { importAlbum: () => { imported = true; } };
}

test('a requested album remains paused until the member explicitly plays it after import', async ({ page }) => {
  await mockApi(page, { sidebar_collapsed: false });
  await mockGalleryWall(page);
  const musicCalls = await mockMusic(page);
  const request = await mockRequestQueue(page);
  await page.goto('/audio/title/album-1');
  await signIn(page);

  const player = page.getByRole('region', { name: 'Music player', exact: true });
  await expect(player.getByText('Waiting for requested album')).toBeVisible();
  await expect(player.getByRole('button', { name: 'Play music' })).toBeDisabled();
  await player.getByRole('button', { name: 'Open queue' }).click();
  const room = page.getByRole('dialog', { name: 'Your queue' });
  await expect(room.getByRole('region', { name: 'Unavailable queue entries' })).toContainText('Requested album · Waiting for library import');
  await expect(room.getByRole('button', { name: 'Unavailable queue policy' })).toHaveText('Wait here');

  request.importAlbum();
  await room.getByRole('button', { name: 'Refresh requested albums' }).click();
  await expect(player).toBeHidden();
  await expect(room.getByText('Requested albums refreshed. Choose Play when you are ready.')).toBeVisible();
  await room.getByRole('button', { name: /Song 1/ }).click();
  await expect.poll(() => musicCalls.includes('GET /api/music/tracks/track-1/audio')).toBe(true);
});

test('a member change in another tab closes the authenticated queue without logging out the new member', async ({ page, context }) => {
  await mockApi(page, { sidebar_collapsed: false });
  await mockGalleryWall(page);
  await mockMusic(page);
  await mockRequestQueue(page);
  await page.goto('/audio/title/album-1');
  await expect(page.locator('.g-auth')).toBeVisible();
  await page.route('**/api/session/me', (route) => route.fulfill({ json: {
    user, music_storage_id: 'scope-member-a',
  } }));
  const logouts: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/api/session/logout')) logouts.push(request.method());
  });
  await signIn(page);
  const player = page.getByRole('region', { name: 'Music player', exact: true });
  await player.getByRole('button', { name: 'Open queue' }).click();
  const room = page.getByRole('dialog', { name: 'Your queue' });
  await expect(room).toContainText('Requested album');
  const other = await context.newPage();
  await other.route('**/member-transition', (route) => route.fulfill({ contentType: 'text/html', body: '<title>Member</title>' }));
  await other.goto('/member-transition');
  await other.evaluate(() => {
    localStorage.setItem('lumina:music:active-storage-v2', JSON.stringify({ version: 2, storageId: 'scope-member-b' }));
  });
  await expect(room).toHaveCount(0);
  await expect(player).toHaveCount(0);
  await expect(page.getByText(/Requested album/)).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('lumina:music:active-storage-v2')))
    .toBe(JSON.stringify({ version: 2, storageId: 'scope-member-b' }));
  expect(logouts).toEqual([]);
});

test('moving and undoing the second duplicate keeps the paused cursor and uses successive revisions', async ({ page }) => {
  await mockApi(page, { sidebar_collapsed: false });
  await mockGalleryWall(page);
  const calls = await mockMusic(page);
  const other = { ...track, id: 'track-2', title: 'Song 2', audio_url: '/api/music/tracks/track-2/audio' };
  let queue = [track, other, track];
  let revision = 5;
  const writes: unknown[] = [];
  await page.route('**/api/me/music-session', async (route) => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON();
      writes.push(body);
      queue = body.item_ids.map((id: string) => id === track.id ? track : other);
      revision += 1;
    }
    await route.fulfill({ json: { revision, queue, current_index: 0, position_seconds: 3, repeat: 'off', shuffle: false,
      active_output: { kind: 'browser' }, updated_at: null, removed_count: 0, entry_index: 0,
      entries: queue.map((item) => ({ kind: 'track', item_id: item.id, state: 'playable', tracks: [item] })) } });
  });
  await page.goto('/audio/title/album-1');
  await signIn(page);
  await page.getByRole('button', { name: 'Expand music player for Song 1' }).click();
  await page.getByRole('button', { name: 'Open queue' }).click();
  const room = page.getByRole('dialog', { name: 'Your queue' });
  await room.getByRole('button', { name: 'Move Song 1 earlier' }).click();
  await expect(room.getByRole('status').filter({ hasText: 'Moved Song 1 from position 3 to 2.' })).toBeVisible();
  await room.getByRole('button', { name: 'Undo move' }).click();
  await expect.poll(() => writes).toEqual([
    expect.objectContaining({ base_revision: 5, item_ids: [track.id, track.id, other.id], current_index: 0, position_seconds: 3 }),
    expect.objectContaining({ base_revision: 6, item_ids: [track.id, other.id, track.id], current_index: 0, position_seconds: 3 }),
  ]);
  await expect(room.getByRole('button', { name: 'Undo move' })).toHaveCount(0);
  expect(calls).not.toContain('GET /api/music/tracks/track-1/audio');
});
