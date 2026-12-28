import { describe, expect, it } from 'vitest';

import { musicWaveformPath } from './musicWaveform';

function overview(bytes: Uint8Array) {
  return { version: 1, peaks: btoa(String.fromCharCode(...bytes)) };
}

describe('musicWaveformPath', () => {
  it('pools the fixed 256-byte v1 energy into 150 unamplified round-bar positions', () => {
    const silence = musicWaveformPath(overview(new Uint8Array(256)));
    expect(silence?.match(/M/g)).toHaveLength(150);
    expect(silence).toMatch(/^M1 24v0M3 24v0/);

    const impulse = new Uint8Array(256);
    impulse[0] = 255;
    expect(musicWaveformPath(overview(impulse))).toMatch(/^M1 9.5v29/);
  });

  it('accepts only the compact v1 256-byte overview', () => {
    expect(musicWaveformPath({ version: 2, peaks: overview(new Uint8Array(256)).peaks })).toBeNull();
    expect(musicWaveformPath({ version: 1, peaks: btoa('too short') })).toBeNull();
  });
});
