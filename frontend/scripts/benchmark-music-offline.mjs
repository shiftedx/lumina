import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { arch, platform, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';

const [fixturePath, outputPath, count = '5'] = process.argv.slice(2);
const runs = Number(count);
assert(fixturePath && outputPath && Number.isSafeInteger(runs) && runs > 0,
  'Usage: node frontend/scripts/benchmark-music-offline.mjs Fixture.json new-report.json [runs]');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const origin = new URL(fixture.serverURL);
const username = fixture.musicHomeMemberUsername;
const password = fixture.musicHomeMemberPassword;
assert(origin.protocol === 'http:' && origin.hostname === '127.0.0.1' && fixture.musicHomeWaitRequestID
  && username && password, 'Use a disposable production proof server with LUMINA_MUSIC_HOME_FIXTURE=1');

const album = 'Signals from a Quiet Observatory';
const first = 'First Light in the Listening Room';
const route = '/music-offline.html';
const viewport = { width: 1440, height: 900 };
const options = { baseURL: origin.origin, viewport, channel: 'chrome', args: ['--disable-audio-output'] };
const report = {
  host: { platform: platform(), release: release(), arch: arch() },
  viewport, route, runs, samples: [],
  conditions: 'Headless Chrome, fresh process offline with cloned saved album profile, OS caches uncontrolled',
  metrics: {
    launch_inventory_ms: 'Before persistent Chrome launch to visible enabled saved track button (includes automation)',
    navigation_inventory_ms: 'Document navigation start to observation of same button',
    launch_playing_ui_ms: 'Before Chrome launch through automated selection to visible Pause control',
    click_playing_ui_ms: 'Saved track click event to observed Pause control, no audible output measurement',
  },
};

function savedTrack(page) {
  return page.getByRole('button', { name: `Play ${first}`, exact: true });
}

// Use the secondary proof member, leaving the owner Wait queue intact.
async function download(profile) {
  const context = await chromium.launchPersistentContext(profile, options);
  try {
    report.browser = context.browser()?.version();
    context.setDefaultTimeout(20_000);
    const login = await context.request.post('/api/session/login', { data: { username, password } });
    assert(login.ok());
    const page = context.pages()[0];
    await page.goto('/audio?view=albums');
    await page.getByRole('group', { name: 'Albums', exact: true })
      .getByRole('button', { name: new RegExp(`^${album} by `) }).press('Enter');
    await page.getByRole('heading', { level: 1, name: album }).waitFor();
    await page.getByRole('button', { name: new RegExp(`^Play 1\\. ${first}(?:,|$)`) }).click();
    await page.getByRole('region', { name: 'Music player' })
      .getByRole('button', { name: `Open listening room for ${first}`, exact: true }).click();
    await page.getByRole('dialog', { name: 'Listening room' })
      .getByRole('button', { name: 'Listening controls', exact: true }).click();
    const room = page.getByRole('dialog', { name: 'Listening controls', exact: true });
    await room.getByRole('button', { name: 'Save album', exact: true }).click();
    await room.getByText('2 tracks are ready offline.', { exact: true }).waitFor();
    await page.goto(route);
    await savedTrack(page).waitFor();
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  } finally {
    await context.close();
  }
}

async function measure(profile, sample) {
  const start = performance.now();
  const context = await chromium.launchPersistentContext(profile, { ...options, offline: true });
  try {
    context.setDefaultTimeout(20_000);
    const page = context.pages()[0];
    page.on('pageerror', () => sample.page_errors++);
    sample.stage = 'inventory';
    const response = await page.goto(route, { waitUntil: 'commit' });
    assert(response?.fromServiceWorker());
    const track = savedTrack(page);
    await track.waitFor();
    assert(await track.isEnabled());
    sample.launch_inventory_ms = performance.now() - start;
    sample.navigation_inventory_ms = await page.evaluate(() => performance.now());
    const pause = page.getByRole('button', { name: 'Pause music', exact: true });
    assert(await page.evaluate(() => !navigator.onLine) && !await pause.isVisible());
    sample.stage = 'selection';
    await track.evaluate((button) => button.addEventListener('click', () => {
      performance.mark('saved-click');
    }, { capture: true, once: true }));
    await track.click();
    await pause.waitFor();
    sample.launch_playing_ui_ms = performance.now() - start;
    sample.click_playing_ui_ms = await page.evaluate(() => performance.measure('playing-ui', 'saved-click').duration);
    sample.stage = 'progress';
    await page.getByRole('heading', { name: first, exact: true }).waitFor();
    await page.waitForFunction(() => {
      const slider = document.querySelector('input[aria-label="Track position"]');
      return slider && !slider.disabled && Number(slider.value) > 0;
    });
    assert(await page.evaluate(() => !navigator.onLine));
    assert.equal(sample.page_errors, 0);
    sample.stage = 'complete';
  } finally {
    await context.close();
  }
}

function summarize() {
  report.failed_runs = report.samples.filter((sample) => sample.error).length;
  report.page_errors = report.samples.reduce((sum, sample) => sum + sample.page_errors, 0);
  report.timeouts = report.samples.filter((sample) => sample.error === 'timeout').length;
  // Retain partial measurements even if a later verification failed.
  report.nearest_rank = {};
  for (const key of Object.keys(report.metrics)) {
    const values = report.samples.map((sample) => sample[key]).filter(Number.isFinite).sort((a, b) => a - b);
    const rank = (p) => values[Math.ceil(values.length * p) - 1] ?? null;
    report.nearest_rank[key] = { count: values.length, p50: rank(0.5), p95: rank(0.95), worst: rank(1) };
  }
}

await writeFile(outputPath, JSON.stringify(report), { flag: 'wx' });
const root = await mkdtemp(join(tmpdir(), 'lumina-offline-benchmark-'));
const seed = join(root, 'seed');
const profile = join(root, 'run');
try {
  await download(seed);
  for (let run = 1; run <= runs; run++) {
    const sample = { run, stage: 'copy', page_errors: 0 };
    report.samples.push(sample);
    try {
      await cp(seed, profile, { recursive: true });
      sample.stage = 'launch';
      await measure(profile, sample);
    } catch (error) {
      sample.error = error.name === 'TimeoutError' ? 'timeout' : 'failure';
      process.exitCode = 1;
    } finally {
      summarize();
      await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n');
      await rm(profile, { recursive: true, force: true });
    }
  }
} catch {
  report.setup_or_io_error = true;
  await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n');
  process.exitCode = 1;
} finally {
  await rm(root, { recursive: true, force: true });
}
