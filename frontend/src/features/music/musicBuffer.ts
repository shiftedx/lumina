import type { MusicEngineState } from './musicEngine';

export const EMPTY_PLAYBACK: MusicEngineState = {
  index: -1, position: 0, duration: 0, playing: false, loading: false, error: null,
};

export function createMusicContext(): AudioContext | null {
  const Context = globalThis.AudioContext ?? (globalThis as typeof globalThis & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  return Context ? new Context() : null;
}

export const messageForStatus = (status: number): string => status === 401
  ? 'Sign in again to continue listening.'
  : status === 403 ? 'Listening access is currently unavailable.' : 'This track is unavailable.';

export function predictedDecodedBytes(duration?: number | null, sampleRate?: number | null, channels?: number | null): number | null {
  if (![duration, sampleRate, channels].every((value) => typeof value === 'number' && Number.isFinite(value) && value > 0)) return null;
  const bytes = duration! * sampleRate! * channels! * Float32Array.BYTES_PER_ELEMENT;
  return Number.isFinite(bytes) && bytes > 0 ? bytes : null;
}

export async function readAudioBuffer(
  response: Response, signal: AbortSignal, limit: number, tooLarge: () => Error, checkAbort: () => void,
): Promise<ArrayBuffer> {
  const contentLength = Number(response.headers?.get('content-length'));
  if (contentLength > limit) {
    try {
      await response.body?.cancel();
    } catch {
      // The size error is the useful failure even if the body is already closing.
    }
    throw tooLarge();
  }

  if (!response.body) {
    const bytes = await response.arrayBuffer();
    checkAbort();
    if (bytes.byteLength > limit) {
      throw tooLarge();
    }
    return bytes;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let completed = false;
  let cancellation: Promise<void> | null = null;
  const cancel = (): Promise<void> => {
    if (!cancellation) cancellation = reader.cancel().catch(() => undefined);
    return cancellation;
  };
  const cancelReader = () => {
    void cancel();
  };
  signal.addEventListener('abort', cancelReader, { once: true });
  try {
    while (true) {
      checkAbort();
      const result = await reader.read();
      checkAbort();
      if (result.done) break;
      const chunk = result.value;
      if (!chunk) continue;
      total += chunk.byteLength;
      if (total > limit) {
        throw tooLarge();
      }
      chunks.push(chunk.slice());
    }
    completed = true;
  } finally {
    signal.removeEventListener('abort', cancelReader);
    if (!completed) {
      await cancel();
    }
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes.buffer as ArrayBuffer;
}
