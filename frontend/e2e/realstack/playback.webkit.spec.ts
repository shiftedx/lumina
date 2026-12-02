import { rename } from 'node:fs/promises';
import path from 'node:path';
import { MEDIA_ROOT, expect, libraryItemId, test, videoTime } from './realstack';

test('a legacy source negotiates a proven modern output and WebKit decodes its real frames', async ({ page }) => {
  // The read-only endpoint reports the completed startup encoder probes.
  const report = await page.request.get('/api/admin/diagnostics');
  expect(report.ok()).toBe(true);
  const codecs = ((await report.json()).playback.encode_codecs ?? ['h264']) as string[];
  await page.goto('/library/movies');
  await page.getByRole('button', { name: /^Realstack Legacy,/ }).first().click();
  const created = page.waitForResponse((response) => response.request().method() === 'POST' && /\/playback-sessions$/.test(new URL(response.url()).pathname));
  await page.getByRole('button', { name: /^(Play|Resume(?: at .+)?|Start(?: over)?)$/ }).first().click();
  const response = await created;
  expect(response.ok(), await response.text()).toBe(true);
  const session = await response.json() as { video_codec: string };
  const profiles = new URL(response.url()).searchParams.get('profiles')?.split(',') ?? [];
  const expected = codecs.includes('av1') && profiles.includes('hls-av1-aac') ? 'av1'
    : codecs.includes('hevc') && profiles.includes('hls-hevc-aac') ? 'hevc' : 'h264';
  expect(session.video_codec).toBe(expected);
  await expect(page.getByRole('region', { name: 'Realstack Legacy player' })).toContainText('Transcoded');
  await expect.poll(() => videoTime(page), { timeout: 15_000 }).toBeGreaterThan(0.5);
});

/**
 * Real WebKit decode of the backend's actual H.264/AAC HLS output (issue #136). Bundled
 * Chromium in `playback.spec.ts` only proves the server-side session (manifest + segment
 * bytes); this asserts real frames advance, and that a far seek restarts the conversion
 * and lands near the target (#137's seek-anywhere restart). Runs only under the
 * `webkit-playback` project — see `make e2e-browsers` — and the full `make check` gate.
 */

for (const { title, via, codecs } of [
  { title: 'Realstack Remux', via: 'Remuxed', codecs: 'H.264 / AAC' },
  { title: 'Realstack Transcode', via: 'Transcoded', codecs: 'HEVC / AAC' },
]) {
  test(`${title} plays real frames in WebKit (${via})`, async ({ page }) => {
    if (via === 'Transcoded') {
      // Recent WebKit builds decode HEVC directly. Model a client where HEVC failed so this
      // case continues to exercise the server's real H.264 transcode and WebKit decode path.
      await page.addInitScript(() => localStorage.setItem('lumina.hevcFailed', '1'));
    }
    await page.goto('/library/movies');
    await page.getByRole('button', { name: new RegExp(`^${title},`) }).first().click();
    await page.getByRole('button', { name: /^(Play|Resume(?: at .+)?|Start(?: over)?)$/ }).first().click();
    await expect(page.getByRole('region', { name: `${title} player` })).toContainText(`${codecs} · ${via}`);
    await expect.poll(() => videoTime(page), { timeout: 15_000 }).toBeGreaterThan(0.5);
  });
}

test('seeking beyond the converted range restarts the transcode and lands near the target', async ({ page }) => {
  // Keep this a deterministic transcode scenario on WebKit builds that can decode HEVC.
  await page.addInitScript(() => localStorage.setItem('lumina.hevcFailed', '1'));
  await page.goto('/library/movies');
  await page.getByRole('button', { name: /^Realstack Seek,/ }).first().click();
  await page.getByRole('button', { name: /^(Play|Resume(?: at .+)?|Start(?: over)?)$/ }).first().click();
  await expect(page.getByRole('region', { name: 'Realstack Seek player' })).toContainText('HEVC / AAC · Transcoded');
  // Playing inside the first converted segment proves real WebKit decode before the far seek.
  await expect.poll(() => videoTime(page), { timeout: 15_000 }).toBeGreaterThan(0.5);

  const restart = page.waitForResponse(
    (response) => response.request().method() === 'POST' && /\/playback-sessions\?start=/.test(response.url()),
  );
  // The 90 s fixture's runtime conversion takes several real seconds, so at this point the
  // converted range is only the first few segments — well short of 70 s.
  await page.locator('video').evaluate((video: HTMLVideoElement) => { video.currentTime = 70; });
  const response = await restart;
  expect(response.ok(), await response.text()).toBe(true);

  // Without the #137 restart, hls.js would stall near the old generation's edge (well under
  // 70 s) waiting for segments that were never going to arrive. The fixed generation lands
  // within a second of the 70 s target; pause as soon as it crosses 69 s so the upper bound
  // checks a still frame instead of racing playback that keeps advancing while this polls.
  await expect.poll(() => videoTime(page), { timeout: 20_000 }).toBeGreaterThan(69);
  await page.locator('video').evaluate((video: HTMLVideoElement) => video.pause());
  expect(await videoTime(page)).toBeLessThan(75);
});

test('embedded chapters and Skip Intro follow the episode cut in direct and converted playback', async ({ page }) => {
  const original = await libraryItemId(page, 'Original');
  const converted = await libraryItemId(page, 'Compatible');
  const alternate = await libraryItemId(page, 'Alternate');
  const item = await page.request.get(`/api/library/${original}`);
  expect(item.ok()).toBe(true);
  const detail = await page.request.get(`/api/titles/${(await item.json()).title_id}`);
  expect(detail.ok()).toBe(true);
  const versions = (await detail.json()).versions as Array<{ item_id: string }>;
  expect(versions.map(({ item_id }) => item_id)).toEqual(expect.arrayContaining([original, converted, alternate]));
  const markers = page.locator('[data-player-extension="chapters"] [data-moment-origin="source"]');
  const moments = page.getByRole('tab', { name: 'Moments', exact: true });
  const skip = page.getByRole('button', { name: 'Skip intro', exact: true });
  const chapter = (name: string) => page.getByRole('button', { name: new RegExp(`^Seek to .*: ${name}\\. Chapter from the source`) });

  await test.step('original playback shows and seeks to the selected file’s chapters', async () => {
    await page.goto(`/watch/library/${original}?t=5`);
    await expect(page.getByRole('region', { name: / player$/ })).toContainText('H.264 / AAC · Original');
    await expect.poll(() => videoTime(page)).toBeGreaterThan(5.2);
    await expect(markers).toHaveCount(4);
    await expect(skip).toBeVisible();
    await skip.click();
    await expect.poll(() => videoTime(page)).toBeGreaterThanOrEqual(18);
    await moments.click();
    await expect(page.getByRole('list', { name: 'Chapters & moments' })).toBeVisible();
    await chapter('Cold Open').click();
    await expect.poll(() => videoTime(page)).toBeLessThan(2);
  });

  await test.step('changing versions clears chapters and the opening for the alternate cut', async () => {
    await page.locator('video').evaluate((video: HTMLVideoElement) => video.pause());
    await page.getByRole('button', { name: 'Playback settings' }).click();
    const settings = page.getByRole('group', { name: 'Playback settings' });
    await settings.locator('summary').getByText('Version', { exact: true }).click();
    const cut = settings.getByRole('group', { name: 'Available versions' }).getByRole('radio').nth(versions.findIndex(({ item_id }) => item_id === alternate));
    await cut.focus();
    await cut.press('Space');
    await expect(page).toHaveURL(new RegExp(`/watch/library/${alternate}$`));
    await expect.poll(() => videoTime(page), { timeout: 12_000 }).toBeGreaterThan(5);
    await expect(markers).toHaveCount(0);
    await expect(skip).toHaveCount(0);
    await moments.click();
    await expect(page.getByText('No moments yet.', { exact: false })).toBeVisible();
  });

  await test.step('converted playback keeps source timings from a nonzero start', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    const sessionAt = (start: string) => page.waitForResponse((response) => {
      const url = new URL(response.url());
      return response.status() === 201 && response.request().method() === 'POST'
        && url.pathname === `/api/library/${converted}/playback-sessions`
        && (url.searchParams.get('start') ?? '0') === start;
    });
    const session = sessionAt('5');
    // Open the timestamp through the app's history handler while the previous cut is mounted.
    await page.evaluate((id) => {
      window.history.pushState(null, '', `/watch/library/${id}?t=5`);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, converted);
    const response = await session;
    expect(response.ok(), await response.text()).toBe(true);
    expect(new URL(response.url()).searchParams.get('start')).toBe('5');
    await expect(page.getByRole('region', { name: / player$/ })).toContainText('Transcoded');
    await expect.poll(() => videoTime(page), { timeout: 15_000 }).toBeGreaterThan(5.2);
    await expect(markers).toHaveCount(4);
    await expect(skip).toBeVisible();
    await skip.click();
    await expect.poll(() => videoTime(page)).toBeGreaterThanOrEqual(18);
    await moments.click();
    // The first chapter precedes the current session. Seeking there must start a new conversion.
    const restart = sessionAt('0');
    await chapter('Cold Open').click();
    await restart;
    await expect.poll(async () => {
      const time = await videoTime(page);
      return time > 0.2 && time < 2;
    }, { timeout: 15_000 }).toBe(true);
    await chapter('Act Two').click();
    await expect.poll(() => videoTime(page), { timeout: 15_000 }).toBeGreaterThan(70.2);
    expect(await videoTime(page)).toBeLessThan(75);
  });
});

for (const { cut, hiddenCut, delivery, mode } of [
  { cut: 'Original', hiddenCut: 'Compatible.mkv', delivery: 'media', mode: 'direct' },
  { cut: 'Compatible', hiddenCut: 'Original.mp4', delivery: 'playback-sessions', mode: 'transcode' },
]) {
  test(`recovery keeps the ${mode} cut when the original choice returns before delivery`, async ({ page }) => {
    const [requestedId, resolvedId] = await Promise.all(
      ['Alternate', cut].map((name) => libraryItemId(page, name)),
    );
    const item = await (await page.request.get(`/api/library/${requestedId}`)).json();
    const detail = await (await page.request.get(`/api/titles/${item.title_id}`)).json();
    const versions = detail.versions as Array<{ item_id: string }>;
    const folder = path.join(MEDIA_ROOT, 'Series', 'Realstack Chapters', 'Season 01');
    const requested = path.join(folder, 'Realstack Chapters S01E01 - Alternate.mp4');
    const other = path.join(folder, `Realstack Chapters S01E01 - ${hiddenCut}`);
    await rename(other, other + '.unavailable');
    try {
      await rename(requested, requested + '.unavailable');
      let restored: Promise<void> | undefined;
      try {
        let releaseSubtitles!: () => void;
        const subtitlesReady = new Promise<void>((resolve) => { releaseSubtitles = resolve; });
        await page.route(`**/api/library/${requestedId}/subtitle-tracks*`, async (route) => {
          await subtitlesReady;
          await route.continue();
        });
        const deliveryRoute = new RegExp(`/api/library/[^/]+/${delivery}(?:\\?|$)`);
        await page.route(deliveryRoute, async (route) => {
          restored ??= rename(requested + '.unavailable', requested);
          await restored;
          releaseSubtitles();
          await route.continue();
        });
        const decision = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/library/${requestedId}/playback-options`);
        const delivered = page.waitForResponse((response) => deliveryRoute.test(response.url()));
        await page.goto(`/watch/library/${requestedId}?t=5`);
        const options = await decision;
        expect(options.ok(), await options.text()).toBe(true);
        expect(await options.json()).toMatchObject({ mode, resolved_item_id: resolvedId });
        const response = await delivered;
        expect(new URL(response.url()).pathname).toBe(`/api/library/${resolvedId}/${delivery}`);
        expect(new URL(response.url()).searchParams.get('exact')).toBe('true');
        expect(response.ok()).toBe(true);
        await expect.poll(() => videoTime(page), { timeout: 15_000 }).toBeGreaterThan(5.2);
        const settingsButton = page.getByRole('button', { name: 'Playback settings' });
        const settings = page.getByRole('group', { name: 'Playback settings' });
        await settingsButton.click();
        await settings.locator('summary').getByText('Version', { exact: true }).click();
        const version = (id: string) => settings.getByRole('group', { name: 'Available versions' }).getByRole('radio').nth(versions.findIndex(({ item_id }) => item_id === id));
        await expect(version(resolvedId)).toBeChecked();
        if (mode === 'direct') {
          await settings.locator('summary').getByText('Quality', { exact: true }).click();
          const optionsChanged = page.waitForResponse((candidate) => /\/api\/library\/[^/]+\/playback-options$/.test(new URL(candidate.url()).pathname));
          const changed = page.waitForResponse((candidate) => /\/api\/library\/[^/]+\/playback-sessions$/.test(new URL(candidate.url()).pathname)
            && candidate.request().method() === 'POST');
          await settings.getByRole('radio', { name: '480p' }).press('Space');
          const redecision = new URL((await optionsChanged).url());
          expect(redecision.pathname).toBe(`/api/library/${resolvedId}/playback-options`);
          expect(redecision.searchParams.get('exact')).toBe('true');
          const lower = await changed;
          expect(new URL(lower.url()).pathname).toBe(`/api/library/${resolvedId}/playback-sessions`);
          expect(new URL(lower.url()).searchParams.get('exact')).toBe('true');
          expect(Number(new URL(lower.url()).searchParams.get('start'))).toBeGreaterThanOrEqual(5);
          expect(lower.ok(), await lower.text()).toBe(true);
          await expect.poll(() => videoTime(page), { timeout: 15_000 }).toBeGreaterThan(5.2);
        } else {
          await settings.locator('summary').getByText('Subtitles', { exact: true }).click();
          const captions = settings.getByRole('group', { name: 'Subtitle tracks' });
          await expect(captions.getByRole('radio', { name: /French.*Subtitle file/ })).toBeVisible();
          await expect(captions.getByRole('radio', { name: /English/ })).toHaveCount(0);
          await captions.getByRole('radio', { name: /French.*Subtitle file/ }).press('Space');
          const selected = page.locator('video track[default]');
          await expect(selected).toHaveAttribute('src', new RegExp(`/api/library/${resolvedId}/subtitle-tracks/.+\\?exact=true$`));
          await expect.poll(() => selected.evaluate((track: HTMLTrackElement) => ({
            mode: track.track.mode,
            text: Array.from(track.track.cues ?? [], (cue) => (cue as VTTCue).text),
          }))).toEqual({ mode: 'showing', text: ['Recovered cut only'] });
        }
        await page.keyboard.press('Escape');
        await expect(page.locator('[data-player-extension="chapters"] [data-moment-origin="source"]')).toHaveCount(4);
        const skip = page.getByRole('button', { name: 'Skip intro', exact: true });
        await expect(skip).toBeVisible();
        await skip.click();
        await expect.poll(() => videoTime(page)).toBeGreaterThanOrEqual(18);
        await page.getByRole('tab', { name: 'Moments', exact: true }).click();
        await expect(page.getByRole('button', { name: /^Seek to .*: Act One\. Chapter from the source/ })).toBeVisible();
        if (mode === 'transcode') {
          const restarted = page.waitForResponse((candidate) => deliveryRoute.test(candidate.url())
            && candidate.request().method() === 'POST' && Number(new URL(candidate.url()).searchParams.get('start')) === 0);
          await page.getByRole('button', { name: /^Seek to .*: Cold Open\. Chapter from the source/ }).click();
          const restart = await restarted;
          expect(restart.ok()).toBe(true);
          expect(new URL(restart.url()).pathname).toBe(`/api/library/${resolvedId}/playback-sessions`);
          expect(new URL(restart.url()).searchParams.get('exact')).toBe('true');
          expect((await restart.json()).start).toBe(0);
          await expect.poll(async () => {
            const time = await videoTime(page);
            return time > 0.2 && time < 2;
          }, { timeout: 15_000 }).toBe(true);

          await settingsButton.click();
          await settings.locator('summary').getByText('Version', { exact: true }).click();
          const selectedAgain = page.waitForResponse((candidate) => new URL(candidate.url()).pathname === `/api/library/${requestedId}/playback-options`);
          await version(requestedId).press('Space');
          expect(await (await selectedAgain).json()).toMatchObject({ resolved_item_id: requestedId });
          await expect(page.locator('video')).toHaveAttribute('src', new RegExp(`/api/library/${requestedId}/media\\?exact=true`));
          await expect(page.locator('[data-player-extension="chapters"] [data-moment-origin="source"]')).toHaveCount(0);
        }
      } finally {
        await (restored ?? rename(requested + '.unavailable', requested));
      }
    } finally {
      await rename(other + '.unavailable', other);
    }
  });
}
