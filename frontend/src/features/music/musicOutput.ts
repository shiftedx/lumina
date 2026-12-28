import type { MusicEngineState } from './musicEngine';

export function musicOutput(playback: MusicEngineState, remote: boolean, streaming: boolean, clock: number | null) {
  const mode = !remote && !playback.loading && !playback.error && playback.playbackMode;
  const delivery = remote ? 'Sonos · format unknown'
    : playback.loading ? 'Pending' : !mode ? 'Unknown'
    : mode === 'fallback' ? 'Automatic PCM fallback · WAV' : 'Original audio';
  const rate = playback.bufferRate;
  const input = playback.inputRate;
  const processing = !mode ? 'Unknown' : streaming ? 'Browser streaming · no crossfade'
    : !rate || !Number.isFinite(rate) || rate <= 0 ? 'Gapless buffer'
    : mode === 'native' && input && input !== rate ? `${input / 1000} kHz FLAC → ${rate / 1000} kHz PCM buffer`
    : `Gapless buffer · ${rate / 1000} kHz PCM`;
  const system = mode && !streaming && clock && Number.isFinite(clock) && clock > 0
    ? `${clock / 1000} kHz browser clock · system rate unknown` : 'Unknown';
  return { delivery, processing, system, receiver: 'Unknown' };
}
