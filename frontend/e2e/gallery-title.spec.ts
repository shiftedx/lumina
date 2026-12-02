import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

import { episodeSummary, FIXTURE_AT, keyScenes, movieSummary, seriesSummary, titleDetail, userData } from '../src/test/galleryFixtures';
import type { PlaybackTracks, TitleSummary } from '../src/types';
import { showDetail } from '../src/features/requests/requestsFixtures';
import { type GalleryTitleOptions, mockGalleryTitle } from './gallery-title-mock';
import { item, mockApi, mockTitles, signIn } from './lumina-mock';
import { SYNTHETIC_MEDIA_BASE64, SYNTHETIC_MEDIA_TYPE } from './synthetic-media';

/** Gallery title page over the mocked API. */

const season = (n: number): TitleSummary => movieSummary(`season-${n}`, { type: 'season', name: n ? `Season ${n}` : 'Specials', index_number: n, parent_id: 'series-1' });
const episode = (s: number, e: number, patch: Partial<TitleSummary> = {}) => episodeSummary(s, e, { play_item_id: `item-ep-${s}-${e}`, ...patch });
const seasonTwo = [
  episode(2, 1, { user_data: userData({ played: true }) }), episode(2, 2, { user_data: userData({ position_seconds: 960, duration_seconds: 2640 }) }), ...[3, 4, 5, 6].map((e) => episode(2, e)),
];
const showOptions: GalleryTitleOptions = {
  detail: titleDetail(seriesSummary('series-1', { overview: 'Three keepers, one lighthouse, and a town that depends on both.', user_data: userData({ last_watched_at: FIXTURE_AT, unplayed_count: 5 }) }), {
    children: [season(1), season(2), season(0)], play_next: seasonTwo[1],
    people: [{ name: 'Ines Varga', type: 'Creator' }, { name: 'Mara Quill', role: 'Keeper', type: 'Actor' }],
  }),
  episodes: { 1: [1, 2, 3].map((e) => episode(1, e, { user_data: userData({ played: true }) })), 2: seasonTwo, 0: [episode(0, 1)] },
  summaries: { available: true, items: [{ episode_id: 'ep-2-1', overview: 'Mara finds the logbook under the stairs.' }, { episode_id: 'ep-2-2', overview: 'Spoiler: the ferry never left.' }] },
  recap: { episode_title_id: 'ep-2-2', state: 'fallback', points: [], fallback: [{ episode_id: 'ep-2-1', name: 'Episode 1', season_number: 2, index_number: 1, overview: 'The keepers argue about the lamp.' }], suggest_preroll: false },
};
const movieOptions: GalleryTitleOptions = {
  detail: titleDetail(movieSummary('movie-1', { overview: 'A girl and her grandfather carry a lamp across the ice.' }), {
    people: [{ name: 'Ines Varga', type: 'Director' }, { name: 'Mara Quill', role: 'Keeper', type: 'Actor' }],
  }),
  // lumina-mock knows the movie's versions (item-movie-4k), not the fixture's item-movie-1, so the player stays open.
  keyScenes: { ...keyScenes, item_id: 'item-movie-4k' },
  similar: [movieSummary('movie-2', { name: 'Southern Lantern' })],
};

async function open(page: Page, path: string, options: GalleryTitleOptions, viewport = { width: 1440, height: 900 }) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize(viewport);
  await mockApi(page, { sidebar_collapsed: false });
  await mockTitles(page);
  const calls = await mockGalleryTitle(page, options);
  await page.goto(path);
  await signIn(page);
  return calls;
}

const box = async (page: Page, selector: string) => {
  const found = await page.locator(selector).first().boundingBox();
  if (!found) throw new Error(`${selector} is not visible`);
  return found;
};

test('title pages keep playback clear of integration notices and status requests', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => { if (new URL(request.url()).pathname.startsWith('/api/arr/titles/')) requests.push(request.method()); });
  await open(page, '/', movieOptions);
  await page.route('**/api/arr/titles/**', (route) => route.fulfill({ json: { title_id: 'movie-1', integrations: [{ state: 'registered', stale: true }] } }));
  await page.goto('/title/movie-1');
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
  await page.waitForLoadState('networkidle');
  await expect(page.getByRole('region', { name: 'Integration availability' })).toHaveCount(0);
  await expect(page.getByText(/integration status may be out of date/i)).toHaveCount(0);
  expect(requests).toEqual([]);
});

test('show: meta line, the story so far, the row starting at the next episode, a watched summary but never a spoiler, and resume', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const calls = await open(page, '/title/series-1', showOptions);
  await expect(page.getByRole('heading', { level: 1, name: 'Harbor Lights' })).toBeFocused();
  await expect(page.locator('.t-meta')).toHaveText('2021 · 2 seasons · Drama · Continue S2 · E2, 28 min left');
  await expect(page.getByRole('region', { name: 'The story so far' })).toContainText('From the episode guide');
  await expect(page.getByRole('tab', { name: 'Season 2' })).toHaveAttribute('aria-selected', 'true');
  const row = page.locator('.t-episodes');
  await expect(row.getByRole('button', { name: 'Play 1. Episode 1, S2 · E1, watched', exact: true })).toContainText('Mara finds the logbook under the stairs.');
  await expect(row.getByRole('button', { name: 'Play 2. Episode 2, S2 · E2, in progress, 28 minutes left', exact: true })).toContainText('28 min left');
  await expect(row).not.toContainText('Spoiler');
  expect(await row.evaluate((list) => list.scrollLeft)).toBeGreaterThan(0);
  expect(calls).toContain('GET /api/titles/series-1/episode-summaries?season=2');
  await page.getByRole('button', { name: 'Resume S2 · E2', exact: true }).click();
  await expect(page).toHaveURL(/\/watch\/library\/item-ep-2-2$/);
  expect(errors).toEqual([]);
});

for (const width of [1440, 320]) {
  test(`episode details inspect the chosen file before playback at ${width}px`, async ({ page }, testInfo) => {
    const original = 'item-ep-2-2';
    const dub = 'item-ep-2-2-dub';
    const details = titleDetail(seasonTwo[1], {
      user_data: userData({ ...seasonTwo[1].user_data, resume_item_id: original }),
      versions: [
        { item_id: original, label: 'Original cut', hdr: false, duration_seconds: 2520 },
        { item_id: dub, label: 'Dubbed cut', hdr: false, duration_seconds: 2700 },
      ],
    });
    const seasonOne = showOptions.episodes![1][0];
    const summaryOnly = episode(1, 2, { overview: 'A letter arrives at the lighthouse.' });
    const sideEffects: string[] = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (/\/playback-sessions(?:\/|$)|\/media$/.test(path) || (request.method() !== 'GET' && /\/(?:playback|watched)$/.test(path))) {
        sideEffects.push(`${request.method()} ${path}`);
      }
    });

    const calls = await open(page, '/title/series-1', {
      ...showOptions,
      episodes: { ...showOptions.episodes, 1: [seasonOne, summaryOnly, showOptions.episodes![1][2]] },
      others: [details, titleDetail(seasonOne, { versions: [{ item_id: seasonOne.play_item_id!, hdr: false }] })],
    }, { width, height: 800 });
    const audio = (label: string, language: string) => ({ index: 1, label, language, default: true });
    const originalTracks: PlaybackTracks = {
      embedded_tracks_known: true,
      audio_tracks: [audio('Japanese · Original', 'jpn')],
      subtitle_tracks: [{ id: 'e:2', label: 'Signs & Songs', language: 'jpn', origin: 'embedded', format: 'text', forced: false, default: true, hearing_impaired: true }],
    };
    let originalAvailable = true;
    await page.route(`**/api/library/${original}/playback-tracks`, (route) => originalAvailable
      ? route.fulfill({ json: originalTracks })
      : route.fulfill({ status: 404 }));
    let dubTracks: PlaybackTracks = {
      embedded_tracks_known: true, audio_tracks: [audio('English · Dub', 'eng')], subtitle_tracks: [],
    };
    await page.route(`**/api/library/${dub}/playback-tracks`, (route) => route.fulfill({ json: dubTracks }));
    let finishTrackCheck!: () => void;
    const pendingTrackCheck = new Promise<void>((resolve) => { finishTrackCheck = resolve; });
    await page.route(`**/api/library/${seasonOne.play_item_id}/playback-tracks`, async (route) => {
      await pendingTrackCheck;
      await route.fulfill({ status: 404 });
    });
    await page.route(`**/api/titles/${summaryOnly.id}`, (route) => route.fulfill({ status: 503 }));
    await page.route(`**/api/library/${dub}`, (route) => route.fulfill({
      json: { ...item, id: dub, kind: 'episode', extractor: 'external_library', title: 'Episode 2, dubbed cut', title_id: details.id },
    }));
    await page.route(`**/api/library/${dub}/playback`, (route) => route.fulfill({ json: null }));
    await page.route(`**/api/library/${dub}/playback-options*`, (route) => route.fulfill({
      json: { mode: 'direct', facts: { container: 'webm', video_codec: 'vp9', audio_codec: 'opus', duration: 1.5 } },
    }));
    await page.route(`**/api/library/${original}/playback-options*`, (route) => route.fulfill({
      json: { mode: 'direct', facts: { container: 'webm', video_codec: 'vp9', audio_codec: 'opus', duration: 2520 } },
    }));
    await page.route(`**/api/library/${dub}/media`, (route) => route.fulfill({
      contentType: SYNTHETIC_MEDIA_TYPE, body: Buffer.from(SYNTHETIC_MEDIA_BASE64, 'base64'),
    }));

    const openDetails = page.getByRole('button', { name: 'Details for 2. Episode 2', exact: true });
    await openDetails.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Episode 2' });
    await expect(dialog).toContainText('S2 · E2 · 42m');
    await expect(dialog).toContainText('The keepers argue about the lamp.');
    await expect(dialog.getByText('Japanese · Original')).toBeVisible();
    await expect(dialog.getByText('Signs & Songs · Japanese')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Resume at 16:00' })).toBeEnabled();
    await expect(dialog.getByRole('radio', { name: 'Original cut' })).toBeChecked();
    await dialog.getByRole('radio', { name: 'Dubbed cut' }).check();
    await expect(dialog).toContainText('S2 · E2 · 45m');
    await expect(dialog.getByText('English · Dub')).toBeVisible();
    await expect(dialog.getByText('Japanese · Original')).toHaveCount(0);
    await expect(dialog.getByText('None available.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Play', exact: true })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await dialog.screenshot({ path: testInfo.outputPath('episode-details.png') });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(openDetails).toBeFocused();

    await page.getByRole('tab', { name: 'Season 1' }).click();
    const first = page.getByRole('button', { name: 'Details for 1. Episode 1', exact: true });
    await first.click();
    const firstDialog = page.getByRole('dialog', { name: 'Episode 1' });
    await expect(firstDialog).toContainText('S1 · E1 · 44m');
    await expect(firstDialog.getByRole('status')).toHaveText('Checking audio and subtitles…');
    await expect(firstDialog.getByRole('button', { name: 'Play', exact: true })).toBeDisabled();
    finishTrackCheck();
    await expect(firstDialog.getByText('This version is no longer available.')).toBeVisible();
    await expect(firstDialog.getByRole('button', { name: 'Play', exact: true })).toBeDisabled();
    await firstDialog.getByRole('button', { name: 'Close' }).click();
    await expect(first).toBeFocused();
    expect(calls).toEqual(expect.arrayContaining(['GET /api/titles/ep-2-2', 'GET /api/titles/ep-1-1']));

    await page.getByRole('button', { name: 'Details for 2. Episode 2', exact: true }).click();
    await expect(dialog.getByRole('alert')).toHaveText('Episode details are unavailable.');
    await expect(dialog).toContainText('A letter arrives at the lighthouse.');
    await expect(dialog.getByRole('button', { name: 'Play', exact: true })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close' }).click();

    await page.getByRole('tab', { name: 'Season 2' }).click();
    originalAvailable = false;
    dubTracks = {
      embedded_tracks_known: false,
      audio_tracks: [],
      subtitle_tracks: [{ id: 's:0', label: 'Full dialogue', language: 'pt-BR', origin: 'sidecar', format: 'text', forced: false, default: false, hearing_impaired: false }],
    };
    await openDetails.click();
    await expect(dialog.getByRole('radio', { name: 'Original cut' })).toBeChecked();
    await expect(dialog.getByText('This version is no longer available.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Resume at 16:00' })).toBeDisabled();
    await dialog.getByRole('radio', { name: 'Dubbed cut' }).check();
    await expect(dialog.getByText('Full dialogue · Brazilian Portuguese', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Availability unknown.')).toBeVisible();
    await expect(dialog.getByText('Other tracks may be available.')).toBeVisible();
    await expect(dialog.getByText('This version is no longer available.')).toHaveCount(0);
    expect(sideEffects).toEqual([]);
    await expect(page.locator('video')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Play', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/watch/library/${dub}$`));
    const video = page.locator('video').first();
    await expect(video).toHaveAttribute('src', new RegExp(`/api/library/${dub}/media$`));
    await expect.poll(() => video.evaluate((media: HTMLVideoElement) => media.currentTime)).toBeGreaterThan(0.2);

    originalAvailable = true;
    await page.goto('/title/series-1');
    await openDetails.click();
    await dialog.getByRole('button', { name: 'Resume at 16:00' }).click();
    await expect(page.locator('video').first()).toHaveAttribute('src', new RegExp(`/api/library/${original}/media#t=960$`));

    await page.goto('/title/series-1?season=1');
    await page.getByRole('button', { name: 'Play 1. Episode 1, S1 · E1, watched', exact: true }).click();
    await expect(page).toHaveURL(/\/watch\/library\/item-ep-1-1$/);
    await expect(page.locator('video').first()).toHaveAttribute('src', /\/api\/library\/item-ep-1-1\/media$/);
  });
}

test('movie: a key scene opens the player at its moment', async ({ page }) => {
  await open(page, '/title/movie-1', movieOptions);
  await expect(page.getByRole('region', { name: 'Key scenes' })).toContainText('“Carry it until the ice sings.”');
  // lumina-mock's clip is 1.5 s long, and a start that close to the end restarts at 0; the movie is 1h 52m.
  await page.route('**/api/library/item-movie-4k/playback-options*', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ mode: 'direct', reason: null, facts: { container: 'mp4', video_codec: 'h264', audio_codec: 'aac', width: 160, height: 90, duration: 6720 }, audio_tracks: [], quality_heights: [], loudness_gain_db: null, free_video_slots: 2 }),
  }));
  await page.getByRole('button', { name: 'Play from 12:41' }).click();
  // The route opens with t=761 and the player starts there; once applied the time leaves the address, so a
  // reload resumes from the saved position instead of the quote.
  await expect.poll(() => page.locator('video').first().getAttribute('src')).toMatch(/\/api\/library\/item-movie-4k\/media#t=761$/);
  await expect(page).toHaveURL(/\/watch\/library\/item-movie-4k$/);
});

test('source ratings stay readable in the title heading on desktop and phones', async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, '/title/movie-1', {
    ...movieOptions,
    detail: { ...movieOptions.detail, imdb_rating: 8.2, rotten_tomatoes_rating: 91, metacritic_rating: 74 },
  });
  const ratings = page.locator('dl[aria-label="Ratings"]');
  await expect(ratings.locator('dt')).toHaveText(['IMDb user rating', 'Rotten Tomatoes: Fresh', 'Metacritic: Favorable']);
  await expect(ratings.locator('dd')).toHaveText(['8.2 / 10', '91%', '74 / 100']);
  await expect(ratings.locator('img')).toHaveCount(3);
  await expect.poll(() => ratings.locator('img').evaluateAll((logos) => logos.every((logo) => (logo as HTMLImageElement).complete && (logo as HTMLImageElement).naturalWidth > 0))).toBe(true);
  const imdb = ratings.locator('.t-rating-logo--imdb');
  const imdbBox = await imdb.boundingBox();
  expect(imdbBox!.width).toBeGreaterThan(imdbBox!.height);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(ratings).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const heading = await box(page, '.t-heading');
    for (const entry of await ratings.locator(':scope > div').all()) {
      const rect = await entry.boundingBox();
      expect(rect!.x).toBeGreaterThanOrEqual(heading.x);
      expect(rect!.x + rect!.width).toBeLessThanOrEqual(heading.x + heading.width + 1);
    }
    await page.screenshot({ path: `../output/title-ratings/ratings-${width}.png`, fullPage: true });
    await page.locator('.t-heading').screenshot({ path: `../output/title-ratings/heading-${width}.png` });
  }
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.locator('.t-heading').screenshot({ path: '../output/title-ratings/heading-dark-320.png' });
  const results = await new AxeBuilder({ page }).include('.t-heading').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  expect(results.violations.filter((violation) => ['moderate', 'serious', 'critical'].includes(violation.impact ?? ''))).toEqual([]);
  for (const [score, status] of [[60, 'Fresh'], [59, 'Rotten']] as const) {
    await mockGalleryTitle(page, { ...movieOptions, detail: { ...movieOptions.detail, rotten_tomatoes_rating: score } });
    await page.reload();
    await expect(ratings.locator('dt')).toHaveText([`Rotten Tomatoes: ${status}`]);
    await expect(ratings.locator('dd')).toHaveText([`${score}%`]);
    await expect(ratings.locator('img')).toHaveAttribute('src', `/ratings/rottentomatoes-${status.toLowerCase()}.svg`);
    await expect.poll(() => ratings.locator('img').evaluate((logo) => (logo as HTMLImageElement).naturalWidth > 0)).toBe(true);
    await page.locator('.t-heading').screenshot({ path: `../output/title-ratings/heading-${status.toLowerCase()}-320.png` });
  }
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const [score, status, color] of [[61, 'Favorable', 'rgb(102, 204, 51)'], [60, 'Mixed', 'rgb(255, 204, 51)'], [40, 'Mixed', 'rgb(255, 204, 51)'], [39, 'Unfavorable', 'rgb(255, 0, 0)']] as const) {
      await mockGalleryTitle(page, { ...movieOptions, detail: { ...movieOptions.detail, imdb_rating: 8.2, rotten_tomatoes_rating: 91, metacritic_rating: score } });
      await page.reload();
      await expect(ratings.locator('dt').last()).toHaveText(`Metacritic: ${status}`);
      await expect(ratings.locator('.t-metascore')).toHaveCSS('background-color', color);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
      const audit = await new AxeBuilder({ page }).include('.t-heading').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
      expect(audit.violations.filter((violation) => ['moderate', 'serious', 'critical'].includes(violation.impact ?? ''))).toEqual([]);
      await page.locator('.t-heading').screenshot({ path: `../output/title-ratings/metacritic-${score}-${scheme}-320.png` });
    }
  }
});

test('AI failing: no AI section, no error and no page error, and the teasers still show', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // Every AI request has failed before absence is asserted, so a section that would have shown cannot be missed.
  const failed = ['/recap', '/episode-summaries', '/key-scenes'].map((part) => page.waitForResponse((response) => response.status() === 500 && new URL(response.url()).pathname.endsWith(part)));
  await open(page, '/title/series-1', { ...showOptions, recap: 500, summaries: 500, keyScenes: 500 });
  await expect(page.locator('.t-episodes').getByRole('button', { name: 'Play 3. Episode 3, S2 · E3, unwatched', exact: true })).toContainText('The keepers argue about the lamp.');
  await Promise.all(failed);
  await expect(page.getByRole('region', { name: 'The story so far' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: /Key scenes/ })).toHaveCount(0);
  await expect(page.locator('.t-page [role=alert]')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('deep link: a busy paper field with no text, then the page', async ({ page }) => {
  await open(page, '/title/movie-1', { ...movieOptions, detailDelayMs: 1500 });
  await expect(page.locator('.t-page[aria-busy="true"] .t-hero.is-empty')).toBeVisible();
  await expect(page.locator('.t-page h1')).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1, name: 'Northern Lantern' })).toBeFocused();
});

test('title layout: the hero, side column, episode cards, and a long title description using its available width', async ({ page }) => {
  const overview = 'The keepers follow the coast through a changing season, sharing stories from each town and returning to the lighthouse before nightfall. '.repeat(8);
  await open(page, '/title/series-1', { ...showOptions, detail: { ...showOptions.detail, overview } });
  await expect(page.locator('.t-episodes > li').first()).toBeVisible();
  const hero = await box(page, '.t-hero');
  const main = await box(page, '.t-main');
  const side = await box(page, '.t-side');
  expect(hero.height).toBeCloseTo(738, 0);
  expect((await box(page, '.t-body')).y).toBeCloseTo(hero.y + hero.height, 0);
  expect(side.x).toBeGreaterThan(main.x + main.width);
  expect(side.y).toBeCloseTo((await page.getByText(overview, { exact: true }).boundingBox())!.y, 0);
  expect((await box(page, '.t-episodes > li')).width).toBe(320);
  for (const width of [1920, 1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const description = page.getByText(overview, { exact: true });
    await expect(description).toBeVisible();
    const paragraph = await description.boundingBox();
    const mainColumn = await box(page, '.t-main');
    const sideColumn = await box(page, '.t-side');
    expect(paragraph!.width).toBeGreaterThanOrEqual(mainColumn.width - 1);
    expect(paragraph!.x + paragraph!.width).toBeLessThanOrEqual(mainColumn.x + mainColumn.width + 1);
    if (width > 599) {
      expect(paragraph!.x + paragraph!.width).toBeLessThan(sideColumn.x);
      expect(sideColumn.y).toBeCloseTo(paragraph!.y, 0);
    }
    else expect(sideColumn.y).toBeGreaterThan(paragraph!.y + paragraph!.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: `../output/title-sidebar-alignment/title-${width}.png`, fullPage: true });
  }
  const name = 'Harbor Lights: The Lighthouse Keepers and the Stories of the Northern Coast';
  await mockGalleryTitle(page, { ...showOptions, detail: { ...showOptions.detail, name, overview } });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  expect((await box(page, '.t-side')).y).toBeCloseTo((await page.getByText(overview, { exact: true }).boundingBox())!.y, 0);
  await page.screenshot({ path: '../output/title-sidebar-alignment/title-wrapped.png', fullPage: true });
});

test('desktop over the gallery styles: the art fills the hero, More like this posters are 168px, and Back reads on the art', async ({ page }) => {
  await open(page, '/title/movie-1', movieOptions);
  const poster = page.getByRole('region', { name: 'More like this' }).locator('.t-row-poster');
  await expect(poster).toBeVisible();
  const hero = await box(page, '.t-hero');
  const art = await box(page, '.t-hero-art');
  expect([art.x, art.y, art.width, art.height]).toEqual([hero.x, hero.y, hero.width, hero.height]);
  expect((await poster.boundingBox())?.width).toBe(168);
  const back = page.getByRole('button', { name: 'Back to Movies' });
  expect(await back.evaluate((element) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--g-on-art)';
    element.closest('.gallery')?.append(probe);
    const onArt = getComputedStyle(probe).color;
    probe.remove();
    return getComputedStyle(element).color === onArt;
  })).toBe(true);
});

test('an artless desktop title keeps its heading and Play in the first viewport', async ({ page }) => {
  await open(page, '/title/movie-1', { ...movieOptions, detail: { ...movieOptions.detail, backdrop: null, play_item_id: 'item-movie-4k' } });
  await expect(page.locator('.t-page')).toHaveClass(/is-plain/);
  await expect(page.getByRole('heading', { level: 1 })).toBeInViewport({ ratio: 1 });
  const play = page.getByRole('button', { name: 'Play', exact: true });
  await expect(play).toBeInViewport({ ratio: 1 });
  await play.click();
  await expect(page).toHaveURL(/\/watch\/library\/[^/]+$/);
});

for (const width of [390, 320]) {
  test(`phone ${width}: one column with the story after the actions and the side column after it, sideways rows, no sideways page, 44px targets`, async ({ page }) => {
    await open(page, '/title/series-1', showOptions, { width, height: 844 });
    await expect(page.locator('.t-episodes > li').first()).toBeVisible();
    await expect(page.getByRole('region', { name: 'The story so far' })).toBeVisible();
    const main = await box(page, '.t-main');
    const actions = await box(page, '.t-actions');
    const side = await box(page, '.t-side');
    const story = await box(page, '.t-story');
    // The art-led phone hero stays within the first viewport.
    const hero = await box(page, '.t-hero');
    expect(hero.height).toBeGreaterThan(width);
    expect(hero.height).toBeLessThan(844);
    expect(side.x).toBeCloseTo(main.x, 0);
    // The story so far sits in the main column directly after the actions.
    expect(story.y).toBeGreaterThanOrEqual(actions.y + actions.height);
    expect(side.y).toBeGreaterThan(story.y);
    expect((await box(page, '.t-episodes > li')).width).toBeCloseTo(Math.min(width * 0.72, 300), 0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    const small = await page.locator('.t-page').locator('button:visible, input[type=radio]:visible').evaluateAll((elements) => elements
      .map((element) => ({ name: element.getAttribute('aria-label') || element.textContent?.trim() || element.tagName, box: (element.matches('input') ? element.closest('label') ?? element : element).getBoundingClientRect() }))
      .filter(({ box: rect }) => rect.width < 43.5 || rect.height < 43.5)
      .map(({ name, box: rect }) => `${name} (${Math.round(rect.width)}×${Math.round(rect.height)})`));
    expect(small).toEqual([]);
  });
}

test('keyboard only: the headline takes focus, arrows walk the actions, tabs and episodes, and Escape goes back', async ({ page }) => {
  await open(page, '/title/series-1', showOptions);
  await expect(page.getByRole('heading', { level: 1, name: 'Harbor Lights' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('button', { name: 'Resume S2 · E2', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('button', { name: 'Add to watchlist' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  // The mocked member is an admin: Fix match can wrap the actions onto a second line, which Down visits first.
  if (await page.locator('.t-actions :focus').count()) await page.keyboard.press('ArrowDown');
  await expect(page.locator('[role=tab]:focus')).toHaveCount(1);
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.t-episode:focus')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/\/video\/shows$/);
});

for (const scheme of ['light', 'dark'] as const) {
  for (const [name, path, options] of [['movie', '/title/movie-1', movieOptions], ['show', '/title/series-1', showOptions]] as const) {
    test(`${scheme} ${name}: no serious accessibility violations`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await open(page, path, options);
      await expect(page.locator(name === 'movie' ? '.t-scenes' : '.t-story')).toBeVisible();
      const results = await new AxeBuilder({ page }).include('.t-page').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
      expect(results.violations.filter((violation) => violation.impact === 'serious' || violation.impact === 'critical')
        .map((violation) => `${violation.id}: ${violation.nodes.slice(0, 3).map((node) => node.target.join(' ')).join(', ')}`)).toEqual([]);
    });
  }
}

test('motion: the page fades in, and nothing moves under reduced motion', async ({ page }) => {
  await open(page, '/title/movie-1', movieOptions);
  await expect(page.locator('.t-scenes')).toBeVisible();
  const moving = () => page.locator('.t-page, .t-page *').evaluateAll((elements) => elements.filter((element) => {
    const style = getComputedStyle(element);
    return style.animationName !== 'none' || style.transitionDuration.split(',').some((duration) => parseFloat(duration) > 0);
  }).length);
  expect(await moving()).toBe(0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  expect(await page.locator('.t-page').evaluate((element) => getComputedStyle(element).animationName)).toBe('t-page-in');
});

for (const viewport of [{ width: 1920, height: 1080 }, { width: 390, height: 844 }]) {
  test(`hero framing ${viewport.width}: full bleed with a lower subject above the text fade`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await mockApi(page, { sidebar_collapsed: false });
    await mockTitles(page);
    await mockGalleryTitle(page, { ...movieOptions, detail: { ...movieOptions.detail, backdrop: { ...movieOptions.detail.backdrop!, rendition: null, widths: [] } } });
    // A visible lower-frame subject, rather than a one-pixel mock that cannot expose a bad crop.
    const artwork = '<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080"><rect width="1920" height="1080" fill="navy"/><circle cx="960" cy="842" r="100" fill="gold"/></svg>';
    await page.route((url) => url.pathname === '/api/titles/movie-1/images/Backdrop', (route) => route.fulfill({ contentType: 'image/svg+xml', body: artwork }));
    await page.route('**/api/art/framing?*', (route) => route.fulfill({ json: { state: 'ready', width: 1920, height: 1080, regions: [{ kind: 'subject', x: .42, y: .66, width: .16, height: .25, weight: .8 }] } }));
    await page.goto('/title/movie-1');
    await signIn(page);
    await expect(page.locator('.t-hero .hero-frame')).toHaveAttribute('data-hero-framing', 'ready');
    await expect.poll(() => page.locator('.t-hero .g-art-image').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1920);
    const result = await page.locator('.t-hero .g-art-image').evaluate((image: HTMLImageElement) => {
      const frame = image.closest('.t-hero')!.getBoundingClientRect();
      const box = image.getBoundingClientRect();
      const style = getComputedStyle(image);
      const scale = Math.max(box.width / image.naturalWidth, box.height / image.naturalHeight);
      const yPosition = parseFloat(style.objectPosition.split(' ')[1]) / 100;
      const subjectY = box.y + (box.height - image.naturalHeight * scale) * yPosition + 842 * scale;
      return { fit: style.objectFit, fills: Math.abs(box.width - frame.width) < 1 && Math.abs(box.height - frame.height) < 1, subject: (subjectY - frame.y) / frame.height };
    });
    expect(result.fills).toBe(true);
    expect(result.fit).toBe('cover');
    expect(result.subject).toBeGreaterThan(.2);
    expect(result.subject).toBeLessThan(.9);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const layer = page.locator('.t-hero .hero-frame-foreground');
    await expect(layer).toHaveCSS('animation-play-state', 'running');
    const motion = await layer.evaluate((element) => {
      const animation = element.getAnimations()[0];
      animation.pause();
      const positions = [0, 10_000, 20_000].map((time) => {
        animation.currentTime = time;
        const image = element.querySelector<HTMLImageElement>('.g-art-image')!;
        const frame = element.closest('.t-hero')!.getBoundingClientRect();
        const box = image.getBoundingClientRect();
        const scale = Math.max(box.width / image.naturalWidth, box.height / image.naturalHeight);
        const y = parseFloat(getComputedStyle(image).objectPosition.split(' ')[1]) / 100;
        return { width: box.width, subject: (box.y + (box.height - image.naturalHeight * scale) * y + 842 * scale - frame.y) / frame.height,
          fills: box.left <= frame.left + 1 && box.right >= frame.right - 1 && box.top <= frame.top + 1 && box.bottom >= frame.bottom - 1 };
      });
      animation.play();
      return positions;
    });
    expect(motion[0].width).toBeGreaterThan(motion[2].width);
    for (const position of motion) {
      expect(position.fills).toBe(true);
      expect(position.subject).toBeGreaterThan(.2);
      expect(position.subject).toBeLessThan(.9);
    }
    // Scroll parallax must remain safe at both ends of the independent camera zoom.
    const hero = page.locator('.t-hero');
    const heroBox = (await hero.boundingBox())!;
    for (const time of [0, 20_000]) {
      await layer.evaluate((element, time) => { const animation = element.getAnimations()[0]; animation.pause(); animation.currentTime = time; }, time);
      const offsets: number[] = [];
      for (const progress of [0, .25, .65, 0]) {
        await page.evaluate(({ top, height, progress }) => window.scrollTo({ top: progress ? top + height * progress : 0, behavior: 'instant' }), { top: heroBox.y, height: heroBox.height, progress });
        await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        const position = await page.locator('.t-hero .g-art-image').evaluate((image: HTMLImageElement) => {
          const frame = image.closest('.t-hero')!.getBoundingClientRect();
          const box = image.getBoundingClientRect();
          const scale = Math.max(box.width / image.naturalWidth, box.height / image.naturalHeight);
          const y = parseFloat(getComputedStyle(image).objectPosition.split(' ')[1]) / 100;
          return { offset: box.top - frame.top, subject: (box.y + (box.height - image.naturalHeight * scale) * y + 842 * scale - frame.y) / frame.height,
            fills: box.left <= frame.left + 1 && box.right >= frame.right - 1 && box.top <= frame.top + 1 && box.bottom >= frame.bottom - 1 };
        });
        offsets.push(position.offset);
        expect(position.fills).toBe(true);
        expect(position.subject).toBeGreaterThan(.2);
        expect(position.subject).toBeLessThan(.9);
      }
      expect(offsets[1]).toBeGreaterThan(offsets[0] + .1);
      expect(offsets[2]).toBeGreaterThan(offsets[1] + .1);
      expect(offsets[3]).toBeCloseTo(offsets[0], 0);
    }
    await page.getByRole('region', { name: 'Cast' }).scrollIntoViewIfNeeded();
    await expect(layer).toHaveCSS('animation-play-state', 'paused');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(layer).toHaveCSS('animation-name', 'none');
    await expect(layer).toHaveCSS('translate', 'none');
    await expect(layer).toHaveCSS('scale', 'none');
  });
}

test('cold hero analysis never shifts already displayed artwork and is used on the next visit', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await mockApi(page, { sidebar_collapsed: false });
  await mockTitles(page);
  await mockGalleryTitle(page, movieOptions);
  let completeAnalysis!: () => void;
  const analysis = new Promise<void>((resolve) => { completeAnalysis = resolve; });
  await page.route('**/api/art/framing?*', async (route) => {
    await analysis;
    await route.fulfill({ json: { state: 'ready', width: 1920, height: 1080, regions: [{ kind: 'face', x: .55, y: .15, width: .12, height: .18, weight: 1 }] } });
  });
  await page.goto('/title/movie-1');
  await signIn(page);
  const image = page.locator('.t-hero .g-art-image');
  await expect(image).toBeVisible();
  const originalCrop = await image.evaluate((element) => getComputedStyle(element).objectPosition);
  const response = page.waitForResponse((response) => response.url().includes('/api/art/framing?'));
  completeAnalysis();
  await (await response).finished();
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(await image.evaluate((element) => getComputedStyle(element).objectPosition)).toBe(originalCrop);
  await page.reload();
  await expect(page.locator('.t-hero .hero-frame')).toHaveAttribute('data-hero-framing', 'ready');
  await expect(image).toBeVisible();
  expect(await image.evaluate((element) => getComputedStyle(element).objectPosition)).not.toBe(originalCrop);
});

for (const scheme of ['light', 'dark'] as const) {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    test(`cast portraits ${viewport.width} ${scheme}: readable credits, stable photo fallbacks and a contained keyboard rail`, async ({ page }) => {
      const people = Array.from({ length: 12 }, (_, index) => ({
        name: index === 0 ? 'Alexandra María Delacroix' : index === 1 ? 'Mara Quill' : `Performer ${index + 1}`,
        role: index === 0 ? 'Captain of the Northern Lighthouse and Keeper of the Signal' : index === 1 ? 'Keeper' : 'Harbor resident',
        type: 'Actor' as const,
        image_url: index === 1 ? null : `/api/cast-layout/${index}.jpg`,
      }));
      const credits = [...people, { ...people[0], role: '  captain of the northern lighthouse and keeper of the signal  ' }, { ...people[0], role: 'Narrator' }];
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      await page.setViewportSize(viewport);
      await mockApi(page, { sidebar_collapsed: false });
      await mockTitles(page);
      await mockGalleryTitle(page, { ...movieOptions, detail: { ...movieOptions.detail, people: credits } });
      await page.route('**/api/cast-layout/*.jpg', (route) => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="360"><rect width="240" height="360" fill="#455565"/><ellipse cx="120" cy="290" rx="96" ry="130" fill="#29333d"/><ellipse cx="120" cy="110" rx="62" ry="78" fill="#ceb59c"/></svg>' }));
      await page.goto('/title/movie-1');
      await signIn(page);
      const cast = page.getByRole('region', { name: 'Cast' });
      await cast.scrollIntoViewIfNeeded();
      const performers = cast.getByRole('button');
      await expect(performers).toHaveCount(13);
      await expect(performers.last()).toHaveAccessibleName(`${people[0].name} Narrator`);
      await expect(performers.first()).toHaveAccessibleName(`${people[0].name} ${people[0].role}`);
      const photos = cast.locator('.t-portrait');
      const image = await photos.nth(0).boundingBox();
      const missing = await photos.nth(1).boundingBox();
      expect(image!.width).toBeGreaterThanOrEqual(120);
      expect(image!.height).toBeCloseTo(image!.width * 1.5, 0);
      expect(missing!.width).toBeCloseTo(image!.width, 0);
      expect(missing!.height).toBeCloseTo(image!.height, 0);
      expect(await cast.locator('.t-person-role').first().evaluate((element) => getComputedStyle(element).textTransform)).toBe('none');
      await cast.screenshot({ path: `../output/cast-portrait-layout/layout-${viewport.width}-${scheme}.png` });
      await performers.first().focus();
      await page.keyboard.press('ArrowRight');
      await expect(performers.nth(1)).toBeFocused();
      await performers.last().focus();
      expect(await cast.locator('.t-row').evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
      const results = await new AxeBuilder({ page }).include('[aria-labelledby="t-cast-heading"]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
      expect(results.violations).toEqual([]);
      await page.route('**/api/requests/catalog/title/**', (route) => route.fulfill({ json: {
        ...showDetail, title: 'Harbor Lights', poster_url: null, backdrop_url: null, seasons: [], trailers: [], recommendations: [], similar: [],
        cast: credits.map((person) => ({ name: person.name, character: person.role, profile_url: person.image_url })),
      } }));
      await page.goto('/requests/title/show/1399');
      const catalogCast = page.getByRole('region', { name: 'Cast' });
      await catalogCast.scrollIntoViewIfNeeded();
      await catalogCast.evaluate((element) => element.scrollIntoView({ block: 'start' }));
      await expect(catalogCast.locator('.rq-person')).toHaveCount(13);
      const catalogPhoto = await catalogCast.locator('.rq-person-photo').first().boundingBox();
      expect(catalogPhoto!.width).toBeCloseTo(image!.width, 0);
      expect(catalogPhoto!.height).toBeCloseTo(image!.height, 0);
      await expect(catalogCast.getByText(people[0].name, { exact: true }).first()).toBeVisible();
      await catalogCast.screenshot({ path: `../output/cast-portrait-layout/catalog-${viewport.width}-${scheme}.png` });
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    });
  }
}

for (const [lens, options] of [['movies', movieOptions], ['shows', showOptions], ['anime', { ...showOptions, detail: { ...showOptions.detail, category: 'anime' as const } }]] as const) {
  test(`cast click opens matching ${lens} library content with Streaming disabled`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await mockApi(page, {});
    await mockTitles(page);
    await mockGalleryTitle(page, options);
    await page.route('**/api/navigation', (route) => route.fulfill({ json: { categories: ['movies', 'tv', 'anime'], features: { streaming: false, requests: false } } }));
    const query = 'Mara Quill';
    const match = lens === 'movies' ? movieSummary('actor-match', { name: 'Another lighthouse film' }) : seriesSummary('actor-match', { name: 'Another lighthouse show', category: lens === 'anime' ? 'anime' : 'shows' });
    await page.route('**/api/titles/actor-match', (route) => route.fulfill({ json: titleDetail(match) }));
    const searches: URL[] = [];
    await page.route('**/api/search?*', (route) => {
      searches.push(new URL(route.request().url()));
      return route.fulfill({ json: { query, mode: 'lexical', matches: [{ kind: 'title', id: match.id, title: match.name, score: 1, lexical_score: 1, semantic_score: 0, match_mode: 'lexical', title_id: match.id, media_title: match }], items: [], index_generation: 1 } });
    });
    await page.goto(`/video/title/${options.detail.id}`);
    await signIn(page);
    await page.getByRole('region', { name: 'Cast' }).getByRole('button', { name: /Mara Quill/ }).click();
    await expect(page).toHaveURL(new RegExp(`/video/${lens}\\?q=Mara(?:\\+|%20)Quill$`));
    await expect(page.getByRole('heading', { name: `Results for “${query}”` })).toBeVisible();
    await expect(page.getByRole('button', { name: new RegExp(`^${match.name}`) })).toBeVisible();
    expect(searches.some((url) => url.searchParams.get('q') === query && url.searchParams.get('scope') === lens)).toBe(true);
    await expect(page.getByText("This library or feature isn't available right now")).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('heading', { name: `Results for “${query}”` })).toBeVisible();
    await page.getByRole('button', { name: new RegExp(`^${match.name}`) }).click();
    await expect(page).toHaveURL(/\/video\/title\/actor-match$/);
    await expect(page.getByRole('heading', { level: 1, name: match.name })).toBeVisible();
  });
}
