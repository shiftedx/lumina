import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

import { mockGalleryWall, mockLibrarySections, wallTitles } from './gallery-mock';
import { mockApi, navigateApp, signIn } from './lumina-mock';
import { musicTracks, mockMusic } from './music-mock';
import { albumSummary, titleDetail } from '../src/test/galleryFixtures';

/** The media-first shell keeps audio playback independent of the page under it. */

async function mockFirstClassMusic(page: Page, count = 120) {
  await mockLibrarySections(page, { albums: count, artists: count === 120 ? 108 : count });
  const artists = wallTitles('artist', 6);
  await page.route((url) => /^\/api\/titles\/artist-\d{4}$/.test(url.pathname), async (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1) as string;
    const artist = artists.find((entry) => entry.id === id) ?? artists[0];
    const ordinal = Number(id.split('-').at(-1));
    const releases = [0, 1, 2, 3].map((index) => albumSummary(`${id}-release-${index}`, { name: `${['Golden Rooms', 'Night Geometry', 'Second Weather', 'Live Current'][index]} ${ordinal + 1}`, parent_id: id, artist_name: artist.name, year: 2024 - index }));
    return route.fulfill({ json: titleDetail({ ...artist, overview: `${artist.name} builds patient songs from field recordings, warm synthesizers, and close harmony.`, genres: ['Electronic', 'Ambient'] }, { children: releases, music: { release_type: null, edition: null, label: null, catalogue_number: null, country: null, original_year: null, origin: ordinal % 2 ? 'Reykjavík' : 'Detroit, Michigan', active_since: String(2008 + ordinal), active_until: null, styles: [], mood: [], discography: [], candidates: [], identified: true } }) });
  });
  await page.route('**/api/music/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/api/music/queue') {
      return json(musicTracks.map((entry) => ({
        id: entry.item_id,
        title: entry.name,
        artist: 'Artist A',
        album_artist: 'Artist A',
        album: 'Album One',
        album_id: 'album-1',
        artist_id: 'artist-1',
        number: entry.number,
        disc: entry.disc,
        duration: 90,
        artwork_url: null,
        audio_url: `/api/music/tracks/${entry.item_id}/audio`,
        codec: 'opus',
        sample_rate: 48_000,
        bit_depth: null,
        channels: 2,
        gain_db: null,
        genres: ['Electronic'],
        edited: false,
      })));
    }
    if (/^\/api\/music\/tracks\/track-\d+\/lyrics$/.test(path)) return json({ plain: null, cues: [], source: null, instrumental: true });
    return route.fallback();
  });
}

test('Movies, Music, and Books are direct destinations while the music queue keeps playing', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await mockApi(page, { sidebar_collapsed: false });
  await mockGalleryWall(page, { artwork: true });
  await mockMusic(page);
  await mockFirstClassMusic(page);
  await page.goto('/audio/title/album-1');
  await signIn(page);

  await expect(page.getByRole('heading', { level: 1, name: 'Album One' })).toBeVisible();
  if (process.env.MUSIC_VISUAL_DIR) await page.screenshot({ path: `${process.env.MUSIC_VISUAL_DIR}/album-page-desktop.png`, fullPage: true });
  await page.getByRole('button', { name: 'Play album', exact: true }).click();
  const player = page.getByRole('region', { name: 'Music player', exact: true });
  await expect(player).toBeVisible();
  await expect(player.getByRole('button', { name: /Open listening room for Song [123]/ })).toBeVisible();
  if (process.env.MUSIC_VISUAL_DIR) {
    await player.getByRole('button', { name: /Open listening room for Song [123]/ }).click();
    await expect(page.getByRole('dialog', { name: 'Listening room' })).toBeVisible();
    await page.screenshot({ path: `${process.env.MUSIC_VISUAL_DIR}/listening-room-desktop.png`, fullPage: true });
    await page.getByRole('button', { name: 'Close listening room' }).click();
  }

  await navigateApp(page, 'Video');
  await expect(page).toHaveURL(/\/video\/movies$/);
  await expect(player).toBeVisible();

  await navigateApp(page, 'Books');
  await expect(page).toHaveURL(/\/books$/);
  await expect(page.getByText('A home for every story')).toBeVisible();
  await expect(player).toBeVisible();

  await navigateApp(page, 'Audio');
  await expect(page).toHaveURL(/\/audio$/);
  await expect(player).toBeVisible();
  await expect(player.getByRole('button', { name: /Open listening room for Song [123]/ })).toBeVisible();
  await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: 'Albums', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Recently added', exact: true })).toBeVisible();
  if (process.env.MUSIC_VISUAL_DIR) await page.screenshot({ path: `${process.env.MUSIC_VISUAL_DIR}/audio-browse-desktop.png`, fullPage: true });

  await navigateApp(page, 'Books');
  await navigateApp(page, 'Audio');
  await expect(page).toHaveURL(/audio\?view=albums$/);
  await expect(page.getByRole('group', { name: 'Show' }).getByRole('button', { name: 'Albums' })).toHaveAttribute('aria-pressed', 'true');

  // Settings hides media tabs while playback continues; its dirty controls clear the actual dock.
  await page.setViewportSize({ width: 390, height: 844 });
  await navigateApp(page, 'My Settings');
  await expect(player).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Mobile primary navigation' })).toHaveCount(0);
  const displayName = page.getByRole('textbox', { name: 'Display name', exact: true });
  await displayName.fill('Settings playback check');
  const save = page.getByRole('button', { name: 'Save profile', exact: true });
  await save.focus();
  await expect.poll(async () => {
    const [saveBox, playerBox] = await Promise.all([save.boundingBox(), player.boundingBox()]);
    return Boolean(saveBox && playerBox && saveBox.y + saveBox.height <= playerBox.y + 1);
  }).toBe(true);
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await navigateApp(page, 'Audio');
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(player).toBeVisible();

  const soundstage = page.getByRole('region', { name: 'A room full of records' });
  await page.getByText('From your collection', { exact: true }).click();
  await expect(soundstage.getByRole('button', { name: /A Title 0 by Artist 0/ })).toBeVisible();
  await soundstage.getByRole('button', { name: /A Title 0 by Artist 0/ }).click();
  await expect(page).toHaveURL(/\/audio\/title\/album-0000$/);
  await page.goto('/audio/title/artist-0000');
  await expect(page.getByRole('heading', { level: 1, name: 'A Title 0' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: /^Albums/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play all', exact: true })).toBeEnabled();
  // A full navigation restores the queue paused; only SPA navigation keeps audio playing.
  await expect(player).toBeHidden();
  await expect(page.getByRole('region', { name: 'Mini music player' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 'artist page overflow').toBeLessThanOrEqual(0);
  const artistAccessibility = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  expect(artistAccessibility.violations.filter((violation) => violation.impact === 'serious' || violation.impact === 'critical').map((violation) => violation.id)).toEqual([]);
  if (process.env.MUSIC_VISUAL_DIR) {
    await page.screenshot({ path: `${process.env.MUSIC_VISUAL_DIR}/artist-page-desktop.png`, fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: `${process.env.MUSIC_VISUAL_DIR}/artist-page-phone.png`, fullPage: true });
    await page.goto('/audio/title/album-1');
    await expect(page.getByRole('heading', { level: 1, name: 'Album One' })).toBeVisible();
    await page.screenshot({ path: `${process.env.MUSIC_VISUAL_DIR}/album-page-phone.png`, fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
});

for (const viewport of [{ name: 'desktop', width: 1440, height: 900 }, { name: 'phone', width: 390, height: 844 }, { name: 'tv', width: 1920, height: 1080 }]) {
  test(`the Audio soundstage is accessible and contained at ${viewport.name} size`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' });
    await mockApi(page, { sidebar_collapsed: false });
    await mockGalleryWall(page, { artists: 12, albums: 12, artwork: true });
    await mockMusic(page);
    await mockFirstClassMusic(page, 12);
    await page.goto('/audio');
    await signIn(page);
    await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: 'Albums', exact: true }).click();
    const soundstage = page.getByRole('region', { name: 'A room full of records' });
    await expect(page.getByRole('heading', { name: 'Recently added', exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Recently played', exact: true }).getByText('Album One', { exact: true })).toBeVisible();
    if (process.env.MUSIC_VISUAL_DIR) await page.screenshot({ path: `${process.env.MUSIC_VISUAL_DIR}/audio-browse-${viewport.name}.png`, fullPage: true });
    await page.getByText('From your collection', { exact: true }).click();
    await expect(soundstage).toBeVisible();
    await expect(soundstage.getByRole('button', { name: /A Title 0 by Artist 0/ })).toBeVisible();
    await expect(soundstage.getByRole('button', { name: /C Title 1 by Artist 1/ })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 'page overflow').toBeLessThanOrEqual(0);
    if (viewport.width === 390) {
      await page.getByRole('button', { name: 'Music tools' }).click();
      const menu = page.getByRole('menu', { name: 'Music tools' });
      await expect(menu.getByRole('menuitem', { name: 'Playlists & mixes' })).toBeInViewport();
      await page.keyboard.press('Escape');
    }
    const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
    expect(axe.violations.filter((violation) => violation.impact === 'serious' || violation.impact === 'critical').map((violation) => violation.id)).toEqual([]);
    expect(errors).toEqual([]);
    if (process.env.MUSIC_VISUAL_DIR) await page.screenshot({ path: `${process.env.MUSIC_VISUAL_DIR}/audio-soundstage-${viewport.name}.png`, fullPage: true });
  });
}

if (process.env.LUMINA_C3_STORYBOARD === '1') {
  test('C3 draft cancels Web preview and navigates overflowing TV details', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 720 });
    await page.setContent(readFileSync(new URL('../../docs/design/music-storyboard.html', import.meta.url), 'utf8'));
    await page.selectOption('#surface', 'Web');
    const seek = page.locator('#seek');
    await seek.press('ArrowRight');
    await page.keyboard.press('Tab');
    await expect(page.locator('#apply')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(seek).toBeFocused();
    await expect(seek).toHaveValue('62');
    const credits = page.getByRole('button', { name: 'Credits' });
    await credits.press('Enter');
    const detail = page.locator('#detail');
    await expect(detail).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(credits).toBeFocused();
    await seek.press('ArrowRight');
    await page.check('#large');
    await page.selectOption('#route', 'Failed');
    await page.selectOption('#surface', 'TV');
    await expect(seek).toHaveValue('62');
    await expect(page.locator('#play')).toBeFocused();
    const output = page.getByRole('button', { name: 'Output' });
    // Short route failures can fit even at 200% text. Exercise a long receiver diagnostic.
    await page.locator('#summary').evaluate(node => {
      node.textContent += ' Check the connection to the selected living room speaker.'.repeat(8);
    });
    await output.press('Enter');
    await expect(detail).toBeFocused();
    expect(await detail.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
    await page.keyboard.press('ArrowDown');
    expect(await detail.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
    const back = page.locator('#back');
    for (let i = 0; i < 10 && await detail.evaluate(node => node === document.activeElement); i++) {
      await page.keyboard.press('ArrowDown');
    }
    await expect(back).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(output).toBeFocused();
  });
}

for (const albums of [0, 1, 5000]) {
  test(`Search, Saved and Resume remain reachable with ${albums * 10} tracks`, async ({ page }) => {
    await page.setViewportSize({ width: 1536, height: 960 });
    await mockApi(page, {});
    await mockGalleryWall(page, { albums, artists: albums ? 1 : 0 });
    await mockLibrarySections(page, { albums, artists: albums ? 1 : 0, saved_audio: 0 });
    const records = wallTitles('album', albums, { child_count: 10 });
    await page.route(url => url.pathname === '/api/titles' && url.searchParams.get('type') === 'album', route => {
      const params = new URL(route.request().url()).searchParams;
      const start = Number(params.get('cursor') ?? 0);
      const end = start + Number(params.get('limit') ?? 60);
      return route.fulfill({ json: { items: records.slice(start, end), start_index: start,
        total: start ? null : albums, next_cursor: end < albums ? String(end) : null, letters: null } });
    });
    await page.route('**/api/music/albums/recently-played*', route => route.fulfill({ json: { items: records.slice(0, 1) } }));
    await page.route('**/api/me/music-home/capability', route => route.fulfill({ json: { enabled: true } }));
    await page.route('**/api/me/music-home', route => route.fulfill({ json: {
      layout: { order: ['resume', 'recent', 'playlists', 'downloads', 'mixes'], hidden: [] },
      resume: null, recent: [], playlists: [], mixes: [],
    } }));
    await page.goto('/audio?view=albums');
    await signIn(page);
    await expect(page.getByRole('searchbox', { name: 'Search music' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'All albums' })).toBeVisible();
    if (albums) await expect(page.getByRole('region', { name: 'All albums' }).getByText('A Title 0', { exact: true })).toBeVisible();
    if (albums === 1) await expect(page.getByText('A Title 0', { exact: true })).toHaveCount(1);
    const saved = page.getByRole('button', { name: 'Saved audio', exact: true });
    await saved.click();
    await expect(saved).toHaveAttribute('aria-pressed', 'true');
    await page.goto('/audio?pane=home');
    await expect(page.getByRole('region', { name: 'Resume', exact: true })).toContainText('Play music');
    await navigateApp(page, 'Books');
    await navigateApp(page, 'Audio');
    await expect(saved).toHaveAttribute('aria-pressed', 'true');
  });
}
