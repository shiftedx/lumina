import type { Locator, Page } from '@playwright/test';

import { expect, libraryItemId, test, videoTime } from './realstack';

test.use({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });

async function chooseSubtitle(page: Page, name: RegExp) {
  const settings = page.getByRole('button', { name: 'Playback settings' });
  await settings.click();
  const menu = page.getByRole('group', { name: 'Playback settings' });
  await menu.locator('summary').getByText('Subtitles', { exact: true }).click();
  await menu.getByRole('radio', { name }).press('Space');
  await settings.press('Escape');
  await expect(settings).toHaveAttribute('aria-expanded', 'false');
}

function subtitleState(video: Locator) {
  return video.evaluate((media: HTMLVideoElement) => Array.from(media.textTracks, (track) => ({
    id: track.id,
    mode: track.mode,
    cues: Array.from(track.activeCues ?? [], (entry) => {
      const cue = entry as VTTCue;
      return { text: cue.text, line: cue.line, position: cue.position, align: cue.align };
    }),
  })));
}

async function seekPaused(video: Locator, seconds: number) {
  await video.evaluate((media: HTMLVideoElement, target) => {
    media.pause();
    media.currentTime = target;
  }, seconds);
  await expect.poll(() => video.evaluate((media: HTMLVideoElement) => ({
    time: media.currentTime, paused: media.paused, seeking: media.seeking,
  }))).toEqual({ time: seconds, paused: true, seeking: false });
  // Give the newly decoded paused frame a paint before another seek can replace it.
  await video.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

test('a remux keeps simultaneous signs apart during playback and after seeking', async ({ page }, testInfo) => {
  const id = await libraryItemId(page, 'Realstack Remux');
  await page.goto(`/watch/library/${id}?t=0`);
  const video = page.locator('video');
  await expect(page.getByRole('region', { name: 'Realstack Remux player' })).toContainText('Remuxed');
  await expect.poll(() => videoTime(page), { timeout: 15_000 }).toBeGreaterThan(0.1);
  await video.evaluate((media: HTMLVideoElement) => media.pause());
  await chooseSubtitle(page, /Signs and Dialogue/);
  await expect.poll(() => video.locator('track[id="e:2"]').evaluate((track: HTMLTrackElement) => track.readyState)).toBe(2);

  const selected = [
    { id: 'e:2', mode: 'showing', cues: [
      { text: 'Platform A', line: 15, position: 10, align: 'left' },
      { text: 'Platform B', line: 30, position: 90, align: 'right' },
      { text: 'Meet me downstairs.', line: 'auto', position: 'auto', align: 'center' },
    ] },
    { id: 'e:3', mode: 'disabled', cues: [] },
    { id: 's:0', mode: 'disabled', cues: [] },
  ];
  await video.evaluate(async (media: HTMLVideoElement) => {
    media.currentTime = 0;
    await media.play();
  });
  await expect.poll(() => subtitleState(video)).toEqual(selected);
  // WebKit can clear activeCues while a seek is in progress. Verify both positions have landed.
  await seekPaused(video, 2);
  await expect.poll(async () => (await subtitleState(video)).flatMap((track) => track.cues)).toEqual([]);
  await seekPaused(video, 1);
  await expect.poll(() => subtitleState(video)).toEqual(selected);
  const frame = testInfo.outputPath('styled-ass-at-1s.png');
  await video.screenshot({ path: frame });
  await testInfo.attach('Positioned ASS cues at 1.000 s', { path: frame, contentType: 'image/png' });

  await chooseSubtitle(page, /^Off$/);
  await expect.poll(async () => (await subtitleState(video)).map(({ mode, cues }) => [mode, cues.length])).toEqual([
    ['disabled', 0], ['disabled', 0], ['disabled', 0],
  ]);
  for (const [name, trackId, text] of [
    [/Plain Dialogue/, 'e:3', 'Plain dialogue only.'],
    [/French/, 's:0', 'WebVTT sidecar only.'],
  ] as const) {
    await chooseSubtitle(page, name);
    await expect.poll(() => video.locator(`track[id="${trackId}"]`).evaluate((track: HTMLTrackElement) => track.readyState)).toBe(2);
    // Changing tracks can restore the last player checkpoint. Compare at the same cue time.
    await seekPaused(video, 1);
    await expect.poll(async () => (await subtitleState(video)).filter((track) => track.mode === 'showing')).toEqual([
      { id: trackId, mode: 'showing', cues: [{ text, line: 'auto', position: 'auto', align: 'center' }] },
    ]);
  }
});
