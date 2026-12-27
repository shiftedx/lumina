import type { MusicLyrics, MusicTrack } from './musicTypes';

export interface OfflineTrack {
  key: string;
  owner: string;
  storageScope: 2;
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

const ACTIVE_STORAGE_KEY = 'lumina:music:active-storage-v2';
const LAST_STORAGE_KEY = 'lumina:music:offline-storage-v2';
const STORAGE_REGISTRY_KEY = 'lumina:music:offline-storage-registry-v2';
const STORAGE_SCOPE = 2 as const;
const SHELL_ACK_TIMEOUT_MS = 20_000;

type StorageMarker = { version: 2; storageId: string };
type StorageBinding = { memberId: string; storageId: string };

let storageBinding: StorageBinding | null = null;
let storageGeneration = 0;

function validStorageId(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256;
}

function marker(value: string | null): StorageMarker | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<StorageMarker>;
    return parsed.version === STORAGE_SCOPE && validStorageId(parsed.storageId) ? { version: STORAGE_SCOPE, storageId: parsed.storageId } : null;
  } catch { return null; }
}

function storedScope(key: string): string | null {
  try { return marker(localStorage.getItem(key))?.storageId ?? null; } catch { return null; }
}

function markerFor(storageId: string): string {
  return JSON.stringify({ version: STORAGE_SCOPE, storageId });
}

function storageIdFor(memberId: string): string {
  requireOwner(memberId);
  if (storageBinding?.memberId === memberId) return storageBinding.storageId;
  // The offline shell receives only a previously verified opaque storage ID.
  if (storedScope(LAST_STORAGE_KEY) === memberId) return memberId;
  throw new Error('Offline music is unavailable until this account is verified.');
}

export function offlineStorageId(owner: string): string {
  return storageIdFor(owner);
}

function registerScope(storageId: string): void {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_REGISTRY_KEY) || '[]');
    const scopes = Array.isArray(raw) ? raw.filter(validStorageId) : [];
    if (!scopes.includes(storageId)) localStorage.setItem(STORAGE_REGISTRY_KEY, JSON.stringify([...scopes, storageId].slice(-32)));
  } catch { /* storage blocked */ }
}

function unregisterScope(storageId: string): void {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_REGISTRY_KEY) || '[]');
    if (!Array.isArray(raw)) return;
    localStorage.setItem(STORAGE_REGISTRY_KEY, JSON.stringify(raw.filter((value) => value !== storageId)));
  } catch { /* storage blocked */ }
}

export function bindMusicStorage(memberId: string | null, storageId: string | null): void {
  const next = validStorageId(memberId) && validStorageId(storageId) ? { memberId, storageId } : null;
  if (storageBinding?.memberId === next?.memberId && storageBinding?.storageId === next?.storageId) return;
  storageBinding = next;
  storageGeneration += 1;
  if (downloadScope && (!next || downloadScope.owner !== next.memberId || downloadScope.storageId !== next.storageId)) downloadScope.controller.abort();
}

export function musicStorageGeneration(): number {
  return storageGeneration;
}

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

let downloadScope: { owner: string | null; storageId: string | null; controller: AbortController } | undefined;

export function bindOfflineMusicOwner(owner: string | null, onOwnerLost?: () => void): void {
  const previous = downloadScope;
  const alreadyRevoked = previous?.controller.signal.aborted;
  let storageId: string | null = null;
  if (owner) {
    try { storageId = storageIdFor(owner); } catch { /* online music remains available without offline storage */ }
  }
  downloadScope = { owner, storageId, controller: new AbortController() };
  previous?.controller.abort();
  if (owner && storageId) {
    try { localStorage.setItem(ACTIVE_STORAGE_KEY, markerFor(storageId)); } catch { /* storage blocked */ }
    setLastOfflineOwner(owner);
    const { controller } = downloadScope;
    const checkOwner = (event: StorageEvent | PageTransitionEvent) => {
      if ('key' in event && event.key !== ACTIVE_STORAGE_KEY && event.key !== null) {
        if (event.key !== LAST_STORAGE_KEY || !event.newValue || storedScope(LAST_STORAGE_KEY) === storageId) return;
      }
      if ('persisted' in event && !event.persisted) return;
      try {
        if (storedScope(ACTIVE_STORAGE_KEY) === storageId && !('newValue' in event && marker(event.newValue)?.storageId !== storageId)) return;
      } catch { /* ownership cannot be confirmed */ }
      controller.abort();
      onOwnerLost?.();
      window.dispatchEvent(new Event(MUSIC_OWNER_LOST));
    };
    window.addEventListener('storage', checkOwner, { signal: controller.signal });
    window.addEventListener('pageshow', checkOwner, { signal: controller.signal });
  } else if (previous?.storageId && !alreadyRevoked) {
    clearLastOfflineOwner(previous.storageId);
    try {
      if (storedScope(ACTIVE_STORAGE_KEY) === previous.storageId) localStorage.removeItem(ACTIVE_STORAGE_KEY);
    } catch { /* storage blocked */ }
  }
}

export function offlineDownloadSignal(owner: string, signal: AbortSignal): AbortSignal {
  if (!downloadScope) return signal;
  if (owner !== downloadScope.owner || storageIdFor(owner) !== downloadScope.storageId) throw new DOMException('Member changed', 'AbortError');
  return AbortSignal.any([signal, downloadScope.controller.signal]);
}

export function setLastOfflineOwner(owner: string): void {
  const storageId = storageIdFor(owner);
  if (downloadScope && (downloadScope.owner !== owner || downloadScope.storageId !== storageId || downloadScope.controller.signal.aborted)) return;
  try {
    if (downloadScope && storedScope(ACTIVE_STORAGE_KEY) !== storageId) return;
    localStorage.setItem(LAST_STORAGE_KEY, markerFor(storageId));
    registerScope(storageId);
  } catch { /* a blocked localStorage does not make saved audio unusable */ }
}

function clearLastOfflineOwner(owner: string): void {
  try {
    if (storedScope(LAST_STORAGE_KEY) === owner) localStorage.removeItem(LAST_STORAGE_KEY);
  } catch { /* a blocked localStorage does not make saved audio unusable */ }
}

export function lastOfflineOwner(): string | null {
  return storedScope(LAST_STORAGE_KEY);
}

export async function offlineOwners(): Promise<string[]> {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_REGISTRY_KEY) || '[]');
    const scopes = Array.isArray(raw) ? raw.filter(validStorageId) : [];
    return (await Promise.all(scopes.map(async (scope) => (
      await read((store) => store.index('owner').count(scope)) ? scope : null
    )))).filter((scope): scope is string => scope !== null);
  } catch { return []; }
}

export async function offlineTrackCount(owner: string): Promise<number> {
  const storageId = storageIdFor(owner);
  let count = 0;
  await visitTracks(storageId, (entry) => { if (validAudio(entry)) count++; });
  return count;
}

function matchesOwner(entry: OfflineTrack, owner: string): boolean {
  return entry.storageScope === STORAGE_SCOPE && entry.owner === owner && typeof entry.track?.id === 'string' && entry.track.id.length > 0
    && entry.key === `${owner}:${entry.track.id}`;
}

export async function offlineTracks(owner: string): Promise<OfflineTrack[]> {
  const storageId = storageIdFor(owner);
  return (await read<OfflineTrack[]>((store) => store.index('owner').getAll(storageId)))
    .filter((entry) => matchesOwner(entry, storageId) && validAudio(entry)).sort((a, b) => b.savedAt - a.savedAt);
}

export const MAX_OFFLINE_AUDIO_BYTES = 128 * 1024 * 1024;

export function recognizableAudio(bytes: ArrayBuffer): boolean {
  if (bytes.byteLength < 32) return false;
  const view = new DataView(bytes);
  const header = view.getUint32(0);
  if (header === 0x52494646 && view.getUint32(8) === 0x57415645) { // RIFF WAVE
    const declared = view.getUint32(4, true);
    return bytes.byteLength > 44 && (declared === 0xffffffff || declared + 8 <= bytes.byteLength);
  }
  if (header === 0x664c6143) { // FLAC STREAMINFO must be followed by audio.
    return bytes.byteLength > 42 && (view.getUint32(4) & 0x7fffffff) === 34;
  }
  return header === 0x4f676753 || header === 0x1a45dfa3 // OggS or EBML
    || view.getUint32(4) === 0x66747970 // ftyp
    || (header >>> 8) === 0x494433 || (header >>> 21) === 0x7ff; // ID3 or MPEG sync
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

export async function offlineTrack(owner: string, id: string): Promise<OfflineTrack | undefined> {
  const storageId = storageIdFor(owner);
  const entry = await read<OfflineTrack | undefined>((store) => store.get(`${storageId}:${id}`));
  return entry && matchesOwner(entry, storageId) && entry.track.id === id && validAudio(entry) ? entry : undefined;
}

export async function clearOfflineMusicStorage(storageId: string): Promise<void> {
  if (!validStorageId(storageId)) throw new Error('Offline music storage is unavailable.');
  const keys: string[] = [];
  await visitTracks(storageId, (entry) => keys.push(entry.key));
  if (keys.length) await write((store) => keys.forEach((key) => store.delete(key)));
  clearLastOfflineOwner(storageId);
  unregisterScope(storageId);
  try { localStorage.removeItem(`lumina:music:queue:${storageId}`); } catch { /* storage blocked */ }
}

export async function clearOfflineMusic(owner: string): Promise<void> {
  await clearOfflineMusicStorage(storageIdFor(owner));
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

export { clearLastOfflineOwner, read, validAudio, visitTracks };
