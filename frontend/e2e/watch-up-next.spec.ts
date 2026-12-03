import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

import { fulfillRangeMedia, item, mockApi, mockTitles, movieTitle, signIn, titleEpisodes, titleUserData } from './lumina-mock';

const OUT = process.env.WATCH_QUALITY_OUT;

/** Up next on a library episode: the show's following episodes, no empty queue, no web-video copy; autoplay continues it. */
async function openEpisode(page: Page, itemId: string, viewport = { width: 1440, height: 900 }) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize(viewport);
  await mockApi(page, {});
  await mockTitles(page);
  await page.goto(`/watch/library/${itemId}`);
  await signIn(page);
  await expect(page.locator('video').first()).toBeVisible();
}

test('an episode lists the rest of its show in order and plays the next one when it ends', async ({ page }) => {
  await openEpisode(page, 'item-ep-1-2');
  const rail = page.getByRole('region', { name: 'Up next' });
  await expect(page.locator('.watch-layout.is-library-title')).toBeVisible();
  await expect(rail).toBeVisible();
  await expect(rail.locator('.watch-queue-item strong')).toHaveText(['S1 · E3 · Fog Line', 'S2 · E1 · Low Tide', 'S2 · E2 · The Ferry', 'S2 · E3 · Fog Line']);
  await expect(rail.getByRole('button', { name: 'See all episodes' })).toBeVisible();
  const frame = await page.locator('.player-frame').boundingBox();
  const heading = await page.locator('.watch-local-title').boundingBox();
  const continuation = await page.locator('.watch-local-continuation').boundingBox();
  expect(heading!.y).toBeGreaterThanOrEqual(frame!.y + frame!.height);
  expect(continuation!.y).toBeGreaterThanOrEqual(frame!.y + frame!.height);
  const story = (await page.locator('.watch-local-story').boundingBox())!;
  const tools = (await page.locator('.watch-local-tools').boundingBox())!;
  expect(tools.y - story.y - story.height).toBeLessThanOrEqual(28);
  await expect(page.getByRole('heading', { name: /Your queue/ })).toHaveCount(0);
  await expect(page.getByText(/Related videos appear here/)).toHaveCount(0);
  await page.locator('video').first().evaluate((media: HTMLVideoElement) => media.dispatchEvent(new Event('ended')));
  await expect(page).toHaveURL(/\/watch\/library\/item-ep-1-3$/);
});

test('the rail fits a phone without sideways scroll', async ({ page }) => {
  await openEpisode(page, 'item-ep-2-1', { width: 390, height: 844 });
  await expect(page.getByRole('region', { name: 'Up next' })).toBeVisible();
  const story = await page.locator('.watch-local-story').boundingBox();
  const continuation = await page.locator('.watch-local-continuation').boundingBox();
  expect(continuation!.y).toBeGreaterThanOrEqual(story!.y + story!.height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('a movie outside a collection has no Up next', async ({ page }) => {
  await openEpisode(page, 'item-movie-4k');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.locator('.watch-local-story.is-film')).toBeVisible();
  const frame = await page.locator('.player-frame').boundingBox();
  const title = await page.locator('.watch-local-title').boundingBox();
  expect(title!.y).toBeGreaterThanOrEqual(frame!.y + frame!.height);
  await expect(page.getByRole('heading', { name: 'Up next' })).toHaveCount(0);
  await expect(page.getByText(/Related videos/)).toHaveCount(0);
});

test('a movie collection follows the stage in collection order and never autoplays', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockApi(page, {});
  await mockTitles(page);
  await page.route('**/api/library/item-movie-4k/up-next', route => route.fulfill({ json: {
    kind: 'collection', title: 'Lantern Collection', title_id: 'boxset-lantern', current_id: 'movie-1',
    items: [
      movieTitle,
      { ...movieTitle, id: 'movie-2', name: 'Southern Beacon', year: 2022, play_item_id: 'item-movie-sequel', user_data: titleUserData() },
    ],
  } }));
  await page.goto('/watch/library/item-movie-4k');
  await signIn(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Northern Lantern' })).toBeVisible();
  const collection = page.getByRole('region', { name: 'Lantern Collection' });
  await expect(collection.locator('.watch-queue-item strong')).toHaveText(['Northern Lantern', 'Southern Beacon']);
  await expect(collection.getByRole('button', { name: /^Northern Lantern/ })).toBeDisabled();
  await expect(collection.getByRole('button', { name: /^Northern Lantern/ })).toHaveAttribute('aria-current', 'true');
  await expect(collection.getByRole('button', { name: /^Southern Beacon/ })).toBeEnabled();
  await expect(collection.getByRole('switch', { name: 'Autoplay' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Up next' })).toHaveCount(0);
  const frame = await page.locator('.player-frame').boundingBox();
  const title = await page.locator('.watch-local-title').boundingBox();
  const continuation = await page.locator('.watch-local-continuation').boundingBox();
  expect(title!.y).toBeGreaterThanOrEqual(frame!.y + frame!.height);
  expect(continuation!.y).toBeGreaterThanOrEqual(frame!.y + frame!.height);
  await page.locator('video').first().evaluate((media: HTMLVideoElement) => media.dispatchEvent(new Event('ended')));
  await page.waitForTimeout(100);
  await expect(page).toHaveURL(/\/watch\/library\/item-movie-4k$/);
  if (OUT) {
    mkdirSync(OUT, { recursive: true });
    await page.screenshot({ fullPage: true, path: join(OUT, 'movie-collection-1440-dark.png') });
  }
});

test('fullscreen stays on while autoplay moves to the next episode', async ({ page }) => {
  await openEpisode(page, 'item-ep-1-2');
  await page.locator('.lumina-player').first().hover();
  await page.getByRole('button', { name: 'Enter fullscreen' }).click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement?.className)).toBe('watch-host');
  await page.locator('video').first().evaluate((media: HTMLVideoElement) => media.dispatchEvent(new Event('ended')));
  await expect(page).toHaveURL(/\/watch\/library\/item-ep-1-3$/);
  await expect(page.locator('.lumina-player').first()).toBeVisible();
  expect(await page.evaluate(() => document.fullscreenElement?.className)).toBe('watch-host');
  const frame = await page.locator('.player-frame').first().boundingBox();
  const viewport = page.viewportSize();
  expect(frame && viewport && Math.round(frame.width) === viewport.width && Math.round(frame.height) === viewport.height).toBe(true);
});

test('picture-in-picture stays open while autoplay moves to the next episode', async ({ page }) => {
  await openEpisode(page, 'item-ep-1-2');
  const video = page.locator('.lumina-player video').first();
  await expect.poll(() => video.evaluate((media: HTMLVideoElement) => media.readyState)).toBeGreaterThanOrEqual(1);
  await page.locator('.lumina-player').first().hover();
  await page.getByRole('button', { name: 'Picture in picture' }).click();
  await expect.poll(() => page.evaluate(() => Boolean(document.pictureInPictureElement))).toBe(true);
  await page.evaluate(() => { (window as unknown as { pipVideo: Element | null }).pipVideo = document.pictureInPictureElement; });
  await video.evaluate((media: HTMLVideoElement) => media.dispatchEvent(new Event('ended')));
  await expect(page).toHaveURL(/\/watch\/library\/item-ep-1-3$/);
  await expect.poll(() => page.locator('.lumina-player video').first().getAttribute('src')).toContain('item-ep-1-3');
  // The same element, still in the floating window, now in the next episode's player.
  expect(await page.evaluate(() => {
    const pip = document.pictureInPictureElement;
    return pip !== null && pip === (window as unknown as { pipVideo: Element | null }).pipVideo && pip === document.querySelector('.lumina-player video');
  })).toBe(true);
  expect(await page.evaluate(() => navigator.mediaSession?.metadata?.title)).toBeTruthy();
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  for (const kind of ['movie', 'episode'] as const) {
    test(`compact ${kind} details keep facts and actions without filler at ${viewport.width}px`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: kind === 'movie' ? 'light' : 'dark', reducedMotion: 'reduce' });
      await page.setViewportSize(viewport);
      await mockApi(page, {});
      await mockTitles(page);
      const itemId = kind === 'movie' ? 'item-movie-4k' : 'item-ep-2-3';
      const episodeSynopsis = '0:01 The keepers argue about the lamp.';
      if (kind === 'episode') {
        const episode = titleEpisodes[2][2];
        await page.route(`**/api/library/${itemId}/media`, fulfillRangeMedia);
        await page.route(`**/api/titles/${episode.id}`, route => route.fulfill({ json: { ...episode, overview: episodeSynopsis, versions: [] } }));
        await page.route(`**/api/library/${itemId}`, route => route.fulfill({ json: {
          ...item, id: itemId, title_id: episode.id, kind: 'episode', extractor: 'external_library',
          metadata_json: { description: `  ${episodeSynopsis}` },
          description_timestamps: [{ start: 2, end: 6, seconds: 1, label: '0:01' }],
        } }));
      }
      await page.route(`**/api/library/${itemId}/provenance`, (route) => route.fulfill({ json: {
        origin: 'imported', provider: null, original_url: null, channel: 'Library series', channel_url: null,
        uploaded_on: null, saved_at: '2026-10-01T00:00:00Z', storage_label: 'Media', storage_mode: 'external', media_state: 'available',
        file_size: 1024 ** 3, format: { container: 'matroska', video_codec: 'hevc', audio_codec: 'aac', width: 1920, height: 1080 }, notes_count: 0,
        related: [{ reason: 'same_channel', name: 'Library series', count: 8, items: [{ id: 'duplicate', title: 'Duplicate episode from source' }] }],
      } }));
      await page.goto(`/watch/library/${itemId}`);
      await signIn(page);
      await expect(page.locator('.watch-local-title')).toBeVisible();
      const details = page.getByRole('tabpanel', { name: 'Details', exact: true });
      await expect(details.getByText('1920×1080 · HEVC')).toBeVisible();
      await expect(details.getByText('AAC', { exact: true })).toBeVisible();
      await expect(details.getByText('1.0 GB', { exact: true })).toBeVisible();
      await expect(page.getByText('No synopsis available.')).toHaveCount(0);
      await expect(page.getByText(/No next episode in your library/)).toHaveCount(0);
      await expect(page.getByRole('link', { name: 'Duplicate episode from source' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Share', exact: true })).toBeVisible();
      const synopsis = details.getByText('Synopsis', { exact: true });
      const copy = details.getByText((kind === 'episode' ? episodeSynopsis : movieTitle.overview) as string, { exact: true });
      await expect(copy).toHaveCount(1);
      const source = details.getByText('Source description', { exact: true });
      if (kind === 'episode') {
        await expect(page.getByRole('button', { name: 'See all episodes' })).toBeVisible();
        await expect(source).toHaveCount(0);
      } else {
        await source.press('Enter');
        await expect(details.getByText('theme fixture', { exact: true })).toBeVisible();
        await source.press('Enter');
      }
      const wide = viewport.width > 960;
      await expect(copy).toBeVisible({ visible: wide });
      if (wide && kind === 'episode') {
        const video = page.locator('.lumina-player video').first();
        await expect.poll(() => video.evaluate((media: HTMLVideoElement) => media.readyState)).toBeGreaterThan(0);
        await video.evaluate((media: HTMLVideoElement) => { media.pause(); media.currentTime = 0; });
        await details.getByRole('button', { name: 'Seek to 0:01' }).press('Enter');
        await expect.poll(() => video.evaluate((media: HTMLVideoElement) => media.currentTime)).toBeCloseTo(1, 1);
      }
      await page.setViewportSize({ width: wide ? 390 : 1440, height: viewport.height });
      await expect(copy).toBeVisible({ visible: !wide });
      await synopsis.press('Enter');
      await expect(copy).toBeVisible({ visible: wide });
      await page.setViewportSize(viewport);
      await page.setViewportSize({ width: wide ? 390 : 1440, height: viewport.height });
      await expect(copy).toBeVisible({ visible: wide });
      await page.setViewportSize(viewport);
      await expect(details.getByText('Imported from Media')).toBeHidden();
      await details.getByText('Source history', { exact: true }).click();
      await expect(details.getByText('Imported from Media')).toBeVisible();
      await details.getByText('Source history', { exact: true }).click();
      const frame = (await page.locator('.player-frame').boundingBox())!;
      const title = (await page.locator('.watch-local-title').boundingBox())!;
      expect(title.y - frame.y - frame.height).toBeLessThan(64);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.locator('.watch-local-story').evaluate((element) => window.scrollTo(0, window.scrollY + element.getBoundingClientRect().top - 100));
      await page.screenshot({ path: `../output/playwright/watch-details-${kind}-${viewport.width}.png` });
    });
  }
}
