import type { MusicLyrics, MusicTrack } from './musicTypes';
import { MAX_OFFLINE_AUDIO_BYTES, lastOfflineOwner, recognizableAudio, offlineDownloadSignal, offlineStorageId, requireOwner, setLastOfflineOwner, write, type OfflineTrack } from './musicOfflineStore';

export {
  OFFLINE_DATABASE_NAME, OFFLINE_STORE_NAME, OFFLINE_SHELL_MESSAGE, OFFLINE_SHELL_READY, OFFLINE_SHELL_ERROR,
  clearOfflineMusic, clearOfflineMusicStorage, enableOfflineShell, lastOfflineOwner, offlineOwners, offlineTrack, offlineTrackCount,
  type OfflineInventoryItem, offlineTracks, type OfflineTrack,
} from './musicOfflineStore';

export { offlineInventory, removeOfflineTrack } from './musicOfflineInventory';
export { MAX_OFFLINE_AUDIO_BYTES } from './musicOfflineStore';
export const MAX_OFFLINE_ARTWORK_BYTES = 2 * 1024 * 1024;

function abortError(): Error {
  if (typeof DOMException !== 'undefined') return new DOMException('Offline download cancelled.', 'AbortError');
  const error = new Error('Offline download cancelled.');
  error.name = 'AbortError';
  return error;
}

function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError();
}

function isAbortError(error: unknown): boolean {
  return (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'AbortError')
    || (error instanceof Error && error.name === 'AbortError');
}

type DownloadedBody = { bytes: ArrayBuffer; contentType: string };
type OfflineAudioDelivery = DownloadedBody & { compatible?: boolean; codec: string | null; sampleRate: number | null; bitDepth: number | null; channels: number | null };

const PRIVATE_QUERY_KEY = /^(?:token|auth|credential|cookie|session|ticket|sig|signature|secret|password|api[_-]?key|jwt)$/i;
const SERVER_FALLBACK_CODECS = new Set(['aiff', 'aif', 'aifc', 'alac', 'dsd', 'dsf', 'dff']);

function tooLarge(label: string, maxBytes: number): Error {
  const maxMiB = Math.round(maxBytes / 1024 / 1024);
  return new Error(`${label} is larger than the ${maxMiB} MiB offline limit.`);
}

async function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try { await reader.cancel(); } catch { /* the fetch abort or stream close is already the useful outcome */ }
}

async function boundedResponse(url: string, signal: AbortSignal, maxBytes: number, label: string): Promise<DownloadedBody> {
  assertNotAborted(signal);
  const response = await fetch(url, { credentials: 'same-origin', signal });
  assertNotAborted(signal);
  if (!response.ok) {
    try { await response.body?.cancel(); } catch { /* the HTTP status is the useful error */ }
    throw new Error(`${label} could not be downloaded (HTTP ${response.status}).`);
  }

  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    try { await response.body?.cancel(); } catch { /* the size error is the useful outcome */ }
    throw tooLarge(label, maxBytes);
  }

  function verifyLength(size: number) {
    if (response.status === 206 || (contentLength > 0 && !response.headers.has('content-encoding') && size !== contentLength)) {
      throw new Error(`${label} download was incomplete. Try again.`);
    }
  }

  if (!response.body) {
    const bytes = await response.arrayBuffer();
    assertNotAborted(signal);
    if (bytes.byteLength > maxBytes) throw tooLarge(label, maxBytes);
    verifyLength(bytes.byteLength);
    return { bytes, contentType: response.headers.get('content-type') || '' };
  }

  const reader = response.body.getReader();
  // Fill the v1 record directly when the response has an exact decoded length.
  const buffer = Number.isSafeInteger(contentLength) && contentLength > 0 && !response.headers.has('content-encoding')
    ? new Uint8Array(contentLength) : null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  let finished = false;
  const cancelOnAbort = () => { void cancelReader(reader); };
  signal.addEventListener('abort', cancelOnAbort, { once: true });
  try {
    while (true) {
      assertNotAborted(signal);
      const result = await reader.read();
      if (result.done) {
        finished = true;
        break;
      }
      if (!result.value) continue;
      total += result.value.byteLength;
      if (total > maxBytes) {
        await cancelReader(reader);
        finished = true;
        throw tooLarge(label, maxBytes);
      }
      if (buffer) {
        if (total > buffer.length) verifyLength(total);
        buffer.set(result.value, total - result.value.byteLength);
      } else chunks.push(result.value.slice());
    }
  } catch (error) {
    if (signal.aborted && !isAbortError(error)) throw abortError();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancelOnAbort);
    if (!finished) await cancelReader(reader);
    try { reader.releaseLock(); } catch { /* already released by the stream */ }
  }

  verifyLength(total);
  const bytes = buffer ?? new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: bytes.buffer, contentType: response.headers.get('content-type') || '' };
}

async function artworkData(url: string, signal: AbortSignal): Promise<string | null> {
  try {
    const result = await boundedResponse(url, signal, MAX_OFFLINE_ARTWORK_BYTES, 'Artwork');
    if (!result.contentType.toLowerCase().split(';', 1)[0].startsWith('image/')) return null;
    const blob = new Blob([result.bytes], { type: result.contentType });
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('Artwork could not be saved.'));
      reader.readAsDataURL(blob);
    });
  } catch (error) {
    if (signal.aborted || isAbortError(error)) throw abortError();
    return null; // Artwork is optional; an unavailable cover must not lose the audio.
  }
}

function normalizedCodec(codec: string | null | undefined): string {
  return (codec || '').trim().toLowerCase().replace(/^audio\//, '');
}

function playableMime(track: MusicTrack, contentType: string): string {
  const declared = contentType.toLowerCase().split(';', 1)[0].trim();
  if (declared.startsWith('audio/') && declared !== 'audio/octet-stream') return declared;
  const codec = normalizedCodec(track.codec);
  if (codec.includes('flac')) return 'audio/flac';
  if (codec.includes('opus') || codec.includes('vorbis') || codec === 'ogg') return 'audio/ogg';
  if (codec.includes('mp3') || codec.includes('mpeg')) return 'audio/mpeg';
  if (codec.includes('aac') || codec.includes('m4a')) return 'audio/mp4';
  if (codec.includes('pcm') || codec.includes('wav')) return 'audio/wav';
  return declared;
}

function assertBrowserPlayable(track: MusicTrack, downloaded: DownloadedBody): void {
  if (!recognizableAudio(downloaded.bytes)) throw new Error('Downloaded audio is malformed or uses an unrecognized container.');
  const mime = playableMime(track, downloaded.contentType);
  const audio = document.createElement('audio');
  if (!mime || audio.canPlayType(mime) === '') throw new Error(`This browser cannot play the saved ${track.codec || 'audio'} source.`);
}

function parseWavDelivery(downloaded: DownloadedBody): OfflineAudioDelivery {
  const view = new DataView(downloaded.bytes);
  const data = new Uint8Array(downloaded.bytes);
  const ascii = (start: number, length: number) => String.fromCharCode(...data.slice(start, start + length));
  if (data.byteLength < 44 || ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WAVE') {
    throw new Error('The compatible WAV download is malformed.');
  }
  let offset = 12;
  while (offset + 8 <= view.byteLength) {
    const chunk = ascii(offset, 4);
    const size = view.getUint32(offset + 4, true);
    if (chunk === 'fmt ' && size >= 16 && offset + 8 + size <= view.byteLength) {
      const payload = offset + 8;
      const formatTag = view.getUint16(payload, true);
      const channels = view.getUint16(offset + 10, true);
      const sampleRate = view.getUint32(offset + 12, true);
      const bitDepth = view.getUint16(offset + 22, true);
      if (!channels || !sampleRate || !bitDepth) break;
      let pcmFormat = formatTag;
      if (formatTag === 0xfffe) {
        if (size < 40 || view.getUint16(payload + 16, true) < 22) break;
        pcmFormat = view.getUint16(payload + 24, true);
      }
      const integerPcm = pcmFormat === 1 && [16, 24, 32].includes(bitDepth);
      const floatPcm = pcmFormat === 3 && bitDepth === 32;
      if (!integerPcm && !floatPcm) break;
      const codec = floatPcm ? 'pcm_f32le' : `pcm_s${bitDepth}le`;
      return { ...downloaded, codec, sampleRate, bitDepth, channels };
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error('The compatible WAV download has no valid PCM format metadata.');
}

function audioDownloadUrl(track: MusicTrack, fallback: boolean): string {
  const url = new URL(track.audio_url, window.location.origin);
  if (url.origin !== window.location.origin || url.username || url.password || url.hash
    || !/^\/api\/music\/tracks\/[^/]+\/audio$/.test(url.pathname)
    || [...url.searchParams.keys()].some((key) => PRIVATE_QUERY_KEY.test(key))) {
    throw new Error('Offline audio must use a private, same-origin music URL without credentials.');
  }
  const safe = new URL(url.pathname, window.location.origin);
  if (fallback) safe.searchParams.set('format', 'wav');
  safe.searchParams.set('download', 'true');
  return safe.pathname + safe.search;
}

async function offlineAudio(track: MusicTrack, signal: AbortSignal): Promise<OfflineAudioDelivery> {
  const sourceCodec = normalizedCodec(track.codec);
  let nativeFailure: unknown;
  if (!SERVER_FALLBACK_CODECS.has(sourceCodec)) {
    const native = await boundedResponse(audioDownloadUrl(track, false), signal, MAX_OFFLINE_AUDIO_BYTES, 'This track');
    try {
      assertBrowserPlayable(track, native);
      return { ...native, codec: track.codec, sampleRate: track.sample_rate, bitDepth: track.bit_depth, channels: track.channels };
    } catch (error) {
      if (signal.aborted || isAbortError(error)) throw abortError();
      nativeFailure = error;
      // The current browser rejected this source. Save it only if the server supplies
      // a bounded PCM WAV replacement that passes the same local validation.
    }
  }
  try {
    const fallback = await boundedResponse(audioDownloadUrl(track, true), signal, MAX_OFFLINE_AUDIO_BYTES, 'Compatible audio');
    const delivery = parseWavDelivery(fallback);
    assertBrowserPlayable({ ...track, codec: delivery.codec }, fallback);
    return { ...delivery, compatible: true };
  } catch (error) {
    if (signal.aborted || isAbortError(error)) throw abortError();
    if (nativeFailure) throw new Error(`${nativeFailure instanceof Error ? nativeFailure.message : 'The source audio is unsupported'} Compatible fallback failed: ${error instanceof Error ? error.message : 'unknown audio error'}`);
    throw error;
  }
}

function offlineManifest(track: MusicTrack, delivery: OfflineAudioDelivery): MusicTrack {
  // The saved bytes are the source of truth. Keep the IDB manifest useful for the local session while
  // discarding any query string or remote URL that could carry a credential, ticket, or signed-art URL.
  return {
    ...track,
    audio_url: `/api/music/tracks/${encodeURIComponent(track.id)}/audio`,
    artwork_url: null,
    codec: delivery.codec,
    sample_rate: delivery.sampleRate,
    bit_depth: delivery.bitDepth,
    channels: delivery.channels,
  };
}

export async function saveOfflineTrack(owner: string, track: MusicTrack, signal: AbortSignal, lyrics?: MusicLyrics | null): Promise<void> {
  requireOwner(owner);
  const storageId = offlineStorageId(owner);
  signal = offlineDownloadSignal(owner, signal);
  assertNotAborted(signal);
  const initialOwner = lastOfflineOwner();
  const delivery = await offlineAudio(track, signal);
  const audio = delivery.bytes;
  let artwork: string | null = null;
  if (track.artwork_url) artwork = await artworkData(track.artwork_url, signal);
  assertNotAborted(signal);

  // Estimation is advisory. IndexedDB enforces quota if the browser cannot estimate it.
  let estimate: StorageEstimate | undefined;
  try { estimate = await navigator.storage?.estimate?.(); } catch { /* unavailable */ }
  const artworkBytes = artwork ? Math.ceil(artwork.length * 0.75) : 0;
  const required = audio.byteLength + artworkBytes;
  if (estimate?.quota !== undefined && Number.isFinite(estimate.quota) && estimate.quota - (estimate.usage ?? 0) < required) {
    throw new Error('There is not enough offline storage for this track. Free browser storage and retry.');
  }

  assertNotAborted(signal);
  const savedTrack = offlineManifest(track, delivery);
  const record = {
    key: `${storageId}:${track.id}`,
    owner: storageId,
    storageScope: 2,
    track: savedTrack,
    expectedBytes: audio.byteLength,
    compatible: delivery.compatible,
    audio,
    artwork,
    lyrics: lyrics ?? null,
    savedAt: Date.now(),
  } satisfies OfflineTrack;
  const switched = () => {
    const current = lastOfflineOwner();
    return current !== initialOwner && current !== storageId;
  };
  if (switched()) throw abortError();
  await write((store, rejectWrite) => {
    const previous = store.get(record.key);
    previous.onsuccess = () => {
      const row: OfflineTrack | undefined = previous.result;
      if (signal.aborted || switched()) return rejectWrite(abortError());
      const removedIds = row?.owner === storageId && row.storageScope === 2 && row.track?.album_id === track.album_id ? row.removedIds : undefined;
      try {
        const put = store.put({ ...record, removedIds });
        put.onsuccess = () => {
          if (switched()) rejectWrite(abortError());
        };
      } catch (error) { rejectWrite(error); }
    };
  }, signal);
  if (switched()) throw abortError();
  if (lastOfflineOwner() === initialOwner) setLastOfflineOwner(owner);
}
