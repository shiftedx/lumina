import type { MusicLyrics, MusicTrack } from './musicTypes';

export interface OfflineTrack {
  key: string;
  owner: string;
  track: MusicTrack;
  audio: ArrayBuffer;
  removedIds?: string[];
  expectedBytes?: number;
  compatible?: boolean;
  artwork: string | null;
  lyrics?: MusicLyrics | null;
  savedAt: number;
}

export const OFFLINE_DATABASE_NAME = 'lumina-music-offline';
export const OFFLINE_STORE_NAME = 'tracks';
export const OFFLINE_SHELL_MESSAGE = 'CACHE_OFFLINE_SHELL';
export const OFFLINE_SHELL_READY = 'OFFLINE_SHELL_READY';
export const OFFLINE_SHELL_ERROR = 'OFFLINE_SHELL_ERROR';

const ACTIVE_OWNER_KEY = 'lumina:music:active-owner';
const LAST_OWNER_KEY = 'lumina:music:offline-owner';
const SHELL_ACK_TIMEOUT_MS = 20_000;

function storageError(error: unknown, fallback: string): Error {
  const name = typeof DOMException !== 'undefined' && error instanceof DOMException ? error.name : error instanceof Error ? error.name : '';
  if (name === 'AbortError' && error instanceof Error) return error;
  if (name === 'QuotaExceededError') return new Error('Offline storage quota exceeded. Free browser storage and try again.');
  if (error instanceof Error && error.message) return new Error(error.message);
  return new Error(fallback);
}

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(OFFLINE_DATABASE_NAME, 1);
    } catch (error) {
      reject(storageError(error, 'Offline storage is unavailable.'));
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      const transaction = request.transaction;
      const store = db.objectStoreNames.contains(OFFLINE_STORE_NAME)
        ? transaction?.objectStore(OFFLINE_STORE_NAME)
        : db.createObjectStore(OFFLINE_STORE_NAME, { keyPath: 'key' });
      if (store && !store.indexNames.contains('owner')) store.createIndex('owner', 'owner');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(storageError(request.error, 'Offline storage is unavailable.'));
    request.onblocked = () => reject(new Error('Offline storage is busy. Close another Lumina tab and try again.'));
  });
}

async function transact<T>(
  mode: 'readonly' | 'readwrite',
  run: (store: IDBObjectStore, transaction: IDBTransaction, resolve: (value: T) => void, fail: (error: unknown) => void) => void,
): Promise<T> {
  const db = await database();
  try {
    return await new Promise<T>((resolve, reject) => {
      const fail = (error: unknown) => reject(storageError(error, mode === 'readonly'
        ? 'Offline music could not be read.'
        : 'Offline music could not be saved.'));
      try {
        const transaction = db.transaction(OFFLINE_STORE_NAME, mode);
        transaction.onerror = (event) => fail((event.target as IDBRequest).error ?? transaction.error);
        transaction.onabort = () => fail(transaction.error);
        run(transaction.objectStore(OFFLINE_STORE_NAME), transaction, resolve, fail);
      } catch (error) {
        fail(error);
      }
    });
  } finally {
    db.close();
  }
}

function read<T>(run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return transact<T>('readonly', (store, _, resolve, fail) => {
    const request = run(store);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => fail(request.error);
  });
}

export async function write(run: (store: IDBObjectStore, rejectWrite: (error: unknown) => void) => void, signal?: AbortSignal): Promise<void> {
  let cancel: (() => void) | undefined;
  try {
    await transact<void>('readwrite', (store, transaction, resolve, fail) => {
      signal?.throwIfAborted();
      cancel = () => {
        try { transaction.abort(); } catch { /* A committed save must not delete a later replacement. */ }
      };
      signal?.addEventListener('abort', cancel, { once: true });
      run(store, (error) => {
        fail(error);
        cancel?.();
      });
      transaction.oncomplete = () => resolve();
    });
  } finally {
    if (cancel) signal?.removeEventListener('abort', cancel);
    signal?.throwIfAborted();
  }
}

export function requireOwner(owner: string): void {
  if (!owner.trim()) throw new Error('An account is required to use offline music.');
}

export const MUSIC_OWNER_LOST = 'lumina:music-owner-lost';

let downloadScope: { owner: string | null; controller: AbortController } | undefined;

export function bindOfflineMusicOwner(owner: string | null, onOwnerLost?: () => void): void {
  const previous = downloadScope;
  const alreadyRevoked = previous?.controller.signal.aborted;
  downloadScope = { owner, controller: new AbortController() };
  previous?.controller.abort();
  if (owner) {
    try { localStorage.setItem(ACTIVE_OWNER_KEY, owner); } catch { /* storage blocked */ }
    setLastOfflineOwner(owner);
    const { controller } = downloadScope;
    const checkOwner = (event: StorageEvent | PageTransitionEvent) => {
      if ('key' in event && event.key !== ACTIVE_OWNER_KEY && event.key !== null) {
        // Older tabs only publish the launch owner. Removing that marker
        // can also mean that the last saved track was deleted.
        if (event.key !== LAST_OWNER_KEY || !event.newValue || event.newValue === owner) return;
      }
      if ('persisted' in event && !event.persisted) return;
      try {
        if (localStorage.getItem(ACTIVE_OWNER_KEY) === owner && !('newValue' in event && event.newValue !== owner)) return;
      } catch { /* ownership cannot be confirmed */ }
      controller.abort();
      onOwnerLost?.();
      window.dispatchEvent(new Event(MUSIC_OWNER_LOST));
    };
    window.addEventListener('storage', checkOwner, { signal: controller.signal });
    window.addEventListener('pageshow', checkOwner, { signal: controller.signal });
  } else if (previous?.owner && !alreadyRevoked) {
    clearLastOfflineOwner(previous.owner);
    try {
      if (localStorage.getItem(ACTIVE_OWNER_KEY) === previous.owner) localStorage.removeItem(ACTIVE_OWNER_KEY);
    } catch { /* storage blocked */ }
  }
}

export function offlineDownloadSignal(owner: string, signal: AbortSignal): AbortSignal {
  if (!downloadScope) return signal;
  if (owner !== downloadScope.owner) throw new DOMException('Member changed', 'AbortError');
  return AbortSignal.any([signal, downloadScope.controller.signal]);
}

export function setLastOfflineOwner(owner: string): void {
  if (downloadScope && (downloadScope.owner !== owner || downloadScope.controller.signal.aborted)) return;
  try {
    if (downloadScope && localStorage.getItem(ACTIVE_OWNER_KEY) !== owner) return;
    localStorage.setItem(LAST_OWNER_KEY, owner);
  } catch { /* a blocked localStorage does not make saved audio unusable */ }
}

function clearLastOfflineOwner(owner: string): void {
  try {
    if (localStorage.getItem(LAST_OWNER_KEY) === owner) localStorage.removeItem(LAST_OWNER_KEY);
  } catch { /* a blocked localStorage does not make saved audio unusable */ }
}

export function lastOfflineOwner(): string | null {
  try { return localStorage.getItem(LAST_OWNER_KEY); } catch { return null; }
}

export async function offlineOwners(): Promise<string[]> {
  return transact<string[]>('readonly', (store, _, resolve, fail) => {
    const owners: string[] = [];
    const request = store.index('owner').openKeyCursor(null, 'nextunique');
    request.onerror = () => fail(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return resolve(owners);
      if (typeof cursor.key === 'string' && cursor.key.trim()) owners.push(cursor.key);
      cursor.continue();
    };
  });
}

export async function offlineTrackCount(owner: string): Promise<number> {
  requireOwner(owner);
  let count = 0;
  await visitTracks(owner, (entry) => { if (validAudio(entry)) count++; });
  return count;
}

function matchesOwner(entry: OfflineTrack, owner: string): boolean {
  return entry.owner === owner && typeof entry.track?.id === 'string' && entry.track.id.length > 0
    && entry.key === `${owner}:${entry.track.id}`;
}

export async function offlineTracks(owner: string): Promise<OfflineTrack[]> {
  requireOwner(owner);
  return (await read<OfflineTrack[]>((store) => store.index('owner').getAll(owner)))
    .filter((entry) => matchesOwner(entry, owner) && validAudio(entry)).sort((a, b) => b.savedAt - a.savedAt);
}

export const MAX_OFFLINE_AUDIO_BYTES = 128 * 1024 * 1024;

export function recognizableAudio(bytes: ArrayBuffer): boolean {
  if (bytes.byteLength < 32) return false;
  const data = new Uint8Array(bytes, 0, 16);
  const ascii = (start: number, length: number) => String.fromCharCode(...data.slice(start, start + length));
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WAVE') {
    const declared = new DataView(bytes).getUint32(4, true);
    return bytes.byteLength > 44 && (declared === 0xffffffff || declared + 8 <= bytes.byteLength);
  }
  if (ascii(0, 4) === 'fLaC') {
    // STREAMINFO is mandatory and must be followed by audio.
    return bytes.byteLength > 42 && (data[4] & 0x7f) === 0 && data[5] === 0 && data[6] === 0 && data[7] === 34;
  }
  if (ascii(0, 4) === 'OggS') return true;
  if (data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) return true;
  if (ascii(4, 4) === 'ftyp') return true;
  if (ascii(0, 3) === 'ID3') return true;
  return data[0] === 0xff && (data[1] & 0xe0) === 0xe0;
}

function validAudio(entry: OfflineTrack): boolean {
  const size = entry.audio?.byteLength;
  return entry.audio instanceof ArrayBuffer && size > 0 && size <= MAX_OFFLINE_AUDIO_BYTES
    && (entry.expectedBytes === undefined || size === entry.expectedBytes) && recognizableAudio(entry.audio);
}

export type OfflineInventoryItem = Omit<OfflineTrack, 'audio'> & { bytes: number };

// Version 1 embeds audio in each row. Walk one member's records without retaining the buffers.
function visitTracks(owner: string, visit: (entry: OfflineTrack) => void): Promise<void> {
  return transact<void>('readonly', (store, _, resolve, fail) => {
    const request = store.index('owner').openCursor(owner);
    request.onerror = () => fail(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return resolve();
      const entry: OfflineTrack = cursor.value;
      if (matchesOwner(entry, owner)) {
        visit(entry);
      }
      cursor.continue();
    };
  });
}

export async function offlineInventory(owner: string): Promise<OfflineInventoryItem[]> {
  requireOwner(owner);
  const rows: OfflineInventoryItem[] = [];
  await visitTracks(owner, (entry) => {
    const { audio, ...metadata } = entry;
    rows.push({ ...metadata, bytes: validAudio(entry) ? audio.byteLength : 0 });
  });
  return rows.sort((a, b) => b.savedAt - a.savedAt);
}

export async function offlineTrack(owner: string, id: string): Promise<OfflineTrack | undefined> {
  requireOwner(owner);
  const entry = await read<OfflineTrack | undefined>((store) => store.get(`${owner}:${id}`));
  return entry && matchesOwner(entry, owner) && entry.track.id === id && validAudio(entry) ? entry : undefined;
}

export async function removeOfflineTrack(owner: string, id: string): Promise<void> {
  requireOwner(owner);
  await write((store) => {
    const request = store.get(`${owner}:${id}`);
    request.onsuccess = () => {
      const removed: OfflineTrack | undefined = request.result;
      if (removed?.owner !== owner || removed.track?.id !== id) return;
      store.delete(removed.key);
      const album = removed.track.album_id;
      if (!album) return;
      // Carry known gaps on one sibling in the same transaction. The last removal forgets the album.
      const siblings = store.index('owner').openCursor(owner);
      siblings.onsuccess = () => {
        const cursor = siblings.result;
        if (!cursor) return;
        const row: OfflineTrack = cursor.value;
        if (row.track?.album_id !== album) return cursor.continue();
        store.put({ ...row, removedIds: [...new Set([...(row.removedIds ?? []), ...(removed.removedIds ?? []), id])] });
      };
    };
  });
  if (!(await read((store) => store.index('owner').count(owner)))) clearLastOfflineOwner(owner);
}

export async function clearOfflineMusic(owner: string): Promise<void> {
  requireOwner(owner);
  const keys = await read((store) => store.index('owner').getAllKeys(owner));
  if (keys.length) await write((store) => keys.forEach((key) => store.delete(key)));
  clearLastOfflineOwner(owner);
}

function shellMessageError(data: unknown): Error {
  if (data && typeof data === 'object' && 'message' in data && typeof data.message === 'string' && data.message) return new Error(data.message);
  return new Error('The offline listening page could not be prepared.');
}

function awaitShellAck(worker: ServiceWorker): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const serviceWorkers = navigator.serviceWorker;
    let settled = false;
    let channel: MessageChannel | null = null;
    const timeout = window.setTimeout(() => finish(new Error('The offline listening page did not become ready in time.')), SHELL_ACK_TIMEOUT_MS);
    const onMessage = ({ data }: MessageEvent<unknown>) => {
      if (!data || typeof data !== 'object' || !('type' in data)) return;
      if (data.type === OFFLINE_SHELL_READY) finish();
      else if (data.type === OFFLINE_SHELL_ERROR) finish(shellMessageError(data));
    };
    function finish(error?: Error) {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
      serviceWorkers.removeEventListener('message', onMessage);
      channel?.port1.close();
      if (error) reject(error); else resolve();
    }
    serviceWorkers.addEventListener('message', onMessage);
    channel = typeof MessageChannel === 'undefined' ? null : new MessageChannel();
    if (channel) channel.port1.onmessage = onMessage;
    try {
      worker.postMessage({ type: OFFLINE_SHELL_MESSAGE }, channel ? [channel.port2] : []);
    } catch (error) {
      finish(storageError(error, 'The offline listening page could not be prepared.'));
    }
  });
}

export async function enableOfflineShell(): Promise<void> {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) throw new Error('Offline listening needs HTTPS or localhost in this browser.');
  const registration = await navigator.serviceWorker.register('/music-sw.js', { scope: '/' });
  if (typeof registration.update === 'function') await registration.update().catch(() => undefined);
  const ready = await navigator.serviceWorker.ready;
  const worker = ready.active ?? registration.active ?? navigator.serviceWorker.controller;
  if (!worker) throw new Error('The offline listening service is not active yet. Reload this page and try again.');
  return awaitShellAck(worker);
}
