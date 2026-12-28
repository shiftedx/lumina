import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bindMusicStorage, write } from './musicOfflineStore';
import type { MusicTrack } from './musicTypes';
import {
  MAX_OFFLINE_AUDIO_BYTES, OFFLINE_DATABASE_NAME, OFFLINE_STORE_NAME, clearOfflineMusic, enableOfflineShell,
  lastOfflineOwner, offlineInventory, offlineOwners, offlineTrack, offlineTrackCount, offlineTracks, removeOfflineTrack, saveOfflineTrack,
} from './musicOffline';

type Stored = Record<string, unknown> & { key: string; owner: string };

class FakeRequest<T> {
  public result!: T;
  public error: DOMException | null = null;
  public onsuccess: ((event: Event) => void) | null = null;
  public onerror: ((event: Event) => void) | null = null;
  public onupgradeneeded: ((event: Event) => void) | null = null;
  public onblocked: ((event: Event) => void) | null = null;
  public transaction: IDBTransaction | null = null;

  public succeed(result: T): void {
    this.result = result;
    queueMicrotask(() => this.onsuccess?.(new Event('success')));
  }
}

class FakeTransaction {
  public error: DOMException | null = null;
  public oncomplete: (() => void) | null = null;
  public onerror: (() => void) | null = null;
  public onabort: (() => void) | null = null;
  public constructor(private readonly database: FakeDatabase) {}
  public objectStore(name: string): IDBObjectStore { return this.database.store(name) as unknown as IDBObjectStore; }
  public complete(): void { queueMicrotask(() => this.oncomplete?.()); }
}

class FakeIndex {
  public constructor(private readonly values: Map<string, Stored>) {}
  public openCursor(owner: string) {
    const request = new FakeRequest<unknown>();
    const rows = [...this.values.values()].filter((entry) => entry.owner === owner);
    const next = () => request.succeed(rows.length ? { value: rows.shift(), continue: next } : null);
    next();
    return request;
  }
  public openKeyCursor(_query: null, direction: IDBCursorDirection): IDBRequest<IDBCursor | null> {
    const request = new FakeRequest<IDBCursor | null>();
    const keys = [...this.values.values()].map((entry) => entry.owner).sort();
    const iterator = (direction === 'nextunique' ? new Set(keys) : keys).values();
    const advance = () => {
      const next = iterator.next();
      request.succeed(next.done ? null : { key: next.value, continue: advance } as IDBCursor);
    };
    advance();
    return request as unknown as IDBRequest<IDBCursor | null>;
  }
  public count(owner: string): IDBRequest<number> {
    const request = new FakeRequest<number>();
    request.succeed([...this.values.values()].filter((entry) => entry.owner === owner).length);
    return request as unknown as IDBRequest<number>;
  }
  public getAllKeys(owner: string): IDBRequest<string[]> {
    const request = new FakeRequest<string[]>();
    request.succeed([...this.values.values()].filter((entry) => entry.owner === owner).map((entry) => entry.key));
    return request as unknown as IDBRequest<string[]>;
  }
  public getAll(owner: string): IDBRequest<Stored[]> {
    const request = new FakeRequest<Stored[]>();
    request.succeed([...this.values.values()].filter((entry) => entry.owner === owner));
    return request as unknown as IDBRequest<Stored[]>;
  }
}

class FakeStore {
  public readonly indexNames = { contains: (name: string) => name === 'owner' } as unknown as DOMStringList;
  public constructor(private readonly values: Map<string, Stored>, private readonly transaction: FakeTransaction) {}
  public createIndex(): IDBIndex { return new FakeIndex(this.values) as unknown as IDBIndex; }
  public index(name: string): IDBIndex {
    if (name !== 'owner') throw new Error(`Unknown index ${name}`);
    return new FakeIndex(this.values) as unknown as IDBIndex;
  }
  public get(key: string): IDBRequest<Stored | undefined> {
    const request = new FakeRequest<Stored | undefined>();
    request.succeed(this.values.get(key));
    return request as unknown as IDBRequest<Stored | undefined>;
  }
  public getAll(): IDBRequest<Stored[]> {
    const request = new FakeRequest<Stored[]>();
    request.succeed([...this.values.values()]);
    return request as unknown as IDBRequest<Stored[]>;
  }
  public put(value: Stored): IDBRequest<unknown> {
    this.values.set(value.key, value);
    const request = new FakeRequest<unknown>();
    request.succeed(value.key);
    this.transaction.complete();
    return request as unknown as IDBRequest<unknown>;
  }
  public delete(key: string): IDBRequest<unknown> {
    this.values.delete(key);
    const request = new FakeRequest<unknown>();
    request.succeed(undefined);
    this.transaction.complete();
    return request as unknown as IDBRequest<unknown>;
  }
}

class FakeDatabase {
  public readonly objectStoreNames = { contains: (name: string) => name === OFFLINE_STORE_NAME } as unknown as DOMStringList;
  private readonly values = new Map<string, Stored>();
  public store(name: string): FakeStore {
    if (name !== OFFLINE_STORE_NAME) throw new Error(`Unknown store ${name}`);
    return new FakeStore(this.values, new FakeTransaction(this));
  }
  public createObjectStore(): FakeStore { return this.store(OFFLINE_STORE_NAME); }
  public transaction(name: string): IDBTransaction {
    if (name !== OFFLINE_STORE_NAME) throw new Error(`Unknown store ${name}`);
    const transaction = new FakeTransaction(this);
    const store = new FakeStore(this.values, transaction);
    (transaction as FakeTransaction & { objectStore: (value: string) => IDBObjectStore }).objectStore = () => store as unknown as IDBObjectStore;
    return transaction as unknown as IDBTransaction;
  }
  public close(): void {}
}

class FakeIndexedDB {
  private readonly databases = new Map<string, FakeDatabase>();
  public open(name: string): IDBOpenDBRequest {
    const request = new FakeRequest<IDBDatabase>();
    queueMicrotask(() => {
      let database = this.databases.get(name);
      const fresh = !database;
      if (!database) {
        database = new FakeDatabase();
        this.databases.set(name, database);
      }
      request.result = database as unknown as IDBDatabase;
      if (fresh) request.onupgradeneeded?.(new Event('upgradeneeded'));
      queueMicrotask(() => request.onsuccess?.(new Event('success')));
    });
    return request as unknown as IDBOpenDBRequest;
  }
  public clear(): void { this.databases.clear(); }
}

function track(id: string): MusicTrack {
  return {
    id, title: `Track ${id}`, artist: 'Offline Artist', album_artist: 'Offline Artist', album: 'Offline Album', album_id: null,
    artist_id: null, number: 1, disc: 1, duration: 90, artwork_url: null, audio_url: `/api/music/tracks/${id}/audio`,
    codec: 'opus', sample_rate: 48_000, bit_depth: null, channels: 2, gain_db: null, genres: [], edited: false,
  };
}

function webmBytes(): Uint8Array {
  return new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, ...new Uint8Array(64)]);
}

function wavBytes(sampleRate = 96_000, channels = 2, bitDepth = 24, formatTag = 1, subtype?: number): Uint8Array {
  const fmtSize = formatTag === 0xfffe ? 40 : 16;
  const dataOffset = 20 + fmtSize;
  const bytes = new Uint8Array(dataOffset + 8 + channels * bitDepth / 8);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode('RIFF'), 0);
  view.setUint32(4, bytes.byteLength - 8, true);
  bytes.set(new TextEncoder().encode('WAVEfmt '), 8);
  view.setUint32(16, fmtSize, true);
  view.setUint16(20, formatTag, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * bitDepth / 8, true);
  view.setUint16(32, channels * bitDepth / 8, true);
  view.setUint16(34, bitDepth, true);
  if (formatTag === 0xfffe) {
    view.setUint16(36, 22, true);
    view.setUint16(38, bitDepth, true);
    view.setUint16(44, subtype ?? 1, true);
  }
  bytes.set(new TextEncoder().encode('data'), dataOffset);
  view.setUint32(dataOffset + 4, channels * bitDepth / 8, true);
  return bytes;
}

function audioResponse(bytes = webmBytes(), contentType = 'audio/webm'): Response {
  return new Response(Uint8Array.from(bytes).buffer, { status: 200, headers: { 'Content-Type': contentType } });
}

const indexed = new FakeIndexedDB();

beforeEach(() => {
  indexed.clear();
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: indexed });
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => audioResponse()));
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { estimate: vi.fn(async () => ({ quota: 1024 * 1024 * 1024, usage: 0 })) },
  });
  vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('probably');
  bindMusicStorage('member-a', 'scope-a');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('music offline storage', () => {
  it('uses only the verified opaque scope and quarantines legacy member rows', async () => {
    await write((store) => {
      store.put({
        key: 'member-a:legacy', owner: 'member-a', track: track('legacy'), audio: webmBytes().buffer,
        artwork: null, savedAt: Date.now(),
      });
    });
    await saveOfflineTrack('member-a', track('safe'), new AbortController().signal);
    expect((await offlineTracks('member-a')).map((entry) => entry.track.id)).toEqual(['safe']);
    expect((await offlineInventory('member-a')).map((entry) => entry.key)).toEqual(['scope-a:safe']);
    bindMusicStorage('member-b', 'scope-b');
    await expect(offlineTracks('member-a')).rejects.toThrow('verified');
    expect((await offlineTracks('scope-a')).map((entry) => entry.track.id)).toEqual(['safe']);
  });

  it('keeps tracks and cached lyrics isolated by owner and exposes owner listing', async () => {
    const lyrics = { plain: 'One two three', cues: [{ start: 0, text: 'One two three' }], source: 'local', instrumental: false };
    await saveOfflineTrack('member-a', track('a'), new AbortController().signal, lyrics);
    bindMusicStorage('member-b', 'scope-b');
    await saveOfflineTrack('member-b', track('b'), new AbortController().signal);
    bindMusicStorage('member-a', 'scope-a');

    expect((await offlineTracks('member-a')).map((entry) => entry.track.id)).toEqual(['a']);
    bindMusicStorage('member-b', 'scope-b');
    expect((await offlineTracks('member-b')).map((entry) => entry.track.id)).toEqual(['b']);
    bindMusicStorage('member-a', 'scope-a');
    expect((await offlineTrack('member-a', 'b'))).toBeUndefined();
    expect(await offlineOwners()).toEqual(['scope-a', 'scope-b']);
    expect((await offlineTrack('member-a', 'a'))?.lyrics).toEqual(lyrics);
    const inventory = await offlineInventory('member-a');
    expect(inventory).toMatchObject([{ owner: 'scope-a', bytes: webmBytes().byteLength }]);
    expect(inventory[0]).not.toHaveProperty('audio');
    expect(lastOfflineOwner()).toBe('scope-b');
  });

  it('recovers usable local copies while skipping incomplete or misfiled records offline', async () => {
    bindMusicStorage('member', 'scope-member');
    await saveOfflineTrack('member', track('good'), new AbortController().signal);
    const saved = await offlineTrack('member', 'good');
    await write((store) => {
      store.put({ ...saved, key: 'member:empty', track: track('empty'), audio: new ArrayBuffer(0) });
      store.put({ ...saved, key: 'member:other', owner: 'other', track: track('other') });
    });
    vi.mocked(fetch).mockClear();
    expect(await offlineTrack('member', 'other')).toBeUndefined();
    expect(await offlineTrack('member', 'empty')).toBeUndefined();
    expect((await offlineTracks('member')).map((entry) => entry.track.id)).toEqual(['good']);
    await expect(offlineTracks('other')).rejects.toThrow('verified');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('counts and removes saved tracks without bulk reads', async () => {
    const reads = vi.spyOn(FakeIndex.prototype, 'getAll');
    const allReads = vi.spyOn(FakeStore.prototype, 'getAll');
    const { signal } = new AbortController();
    await expect(offlineTrackCount(' ')).rejects.toThrow('An account is required');
    await saveOfflineTrack('member-a', track('a'), signal);
    bindMusicStorage('member-b', 'scope-b');
    expect(await offlineTrackCount('member-b')).toBe(0);
    await saveOfflineTrack('member-b', track('a'), signal);
    await saveOfflineTrack('member-b', track('b'), signal);
    expect(await offlineTrackCount('member-b')).toBe(2);
    expect(await offlineOwners()).toEqual(['scope-a', 'scope-b']);
    await removeOfflineTrack('member-b', 'a');
    expect(lastOfflineOwner()).toBe('scope-b');
    await removeOfflineTrack('member-b', 'b');
    expect(lastOfflineOwner()).toBeNull();
    bindMusicStorage('member-a', 'scope-a');
    expect(await offlineTrackCount('member-a')).toBe(1);
    bindMusicStorage('member-b', 'scope-b');
    await saveOfflineTrack('member-b', track('a'), signal);
    await saveOfflineTrack('member-b', track('b'), signal);
    await clearOfflineMusic('member-b');
    expect(await offlineTrackCount('member-b')).toBe(0);
    bindMusicStorage('member-a', 'scope-a');
    expect(await offlineTrackCount('member-a')).toBe(1);
    expect(reads).not.toHaveBeenCalled();
    expect(allReads).not.toHaveBeenCalled();
  });

  it('removes only the requested owner and clears the last-owner marker when their library is empty', async () => {
    await saveOfflineTrack('member-a', track('a'), new AbortController().signal);
    bindMusicStorage('member-b', 'scope-b');
    await saveOfflineTrack('member-b', track('b'), new AbortController().signal);
    bindMusicStorage('member-a', 'scope-a');
    await removeOfflineTrack('member-a', 'a');

    expect(await offlineTracks('member-a')).toEqual([]);
    bindMusicStorage('member-b', 'scope-b');
    expect((await offlineTracks('member-b'))[0].track.id).toBe('b');
    expect(lastOfflineOwner()).toBe('scope-b');

    await clearOfflineMusic('member-b');
    expect(await offlineOwners()).toEqual([]);
    expect(lastOfflineOwner()).toBeNull();
  });

  it('excludes a truncated row from playback while keeping its sibling available', async () => {
    const { signal } = new AbortController();
    await saveOfflineTrack('member-a', track('a'), signal);
    await saveOfflineTrack('member-a', track('b'), signal);
    // The in-memory IDB fixture returns the underlying records.
    const rows = await offlineTracks('member-a');
    rows.find((row) => row.track.id === 'a')!.audio = webmBytes().slice(0, -1).buffer;
    expect(await offlineTrackCount('member-a')).toBe(1);
    const damaged = rows.find((row) => row.track.id === 'a')!;
    delete damaged.expectedBytes;
    damaged.audio = new Uint8Array([102, 76, 97, 67]).buffer;
    expect(await offlineTrackCount('member-a')).toBe(1);
    const inventory = await offlineInventory('member-a');
    expect(inventory.find((row) => row.track.id === 'a')?.bytes).toBe(0);
    expect(await offlineTrack('member-a', 'a')).toBeUndefined();
    expect((await offlineTrack('member-a', 'b'))?.audio.byteLength).toBe(webmBytes().byteLength);
  });

  it('retains album gaps through removal and replacement until the missing track is saved again', async () => {
    const save = (id: string) => saveOfflineTrack('member-a', { ...track(id), album_id: 'album' }, new AbortController().signal);
    await save('one');
    await save('two');
    await removeOfflineTrack('member-a', 'two');
    await save('one');
    expect(await offlineInventory('member-a')).toMatchObject([{ track: { id: 'one' }, removedIds: ['two'] }]);
    expect(await offlineTrack('member-a', 'two')).toBeUndefined();
    await save('two');
    expect(await offlineTrackCount('member-a')).toBe(2);
  });

  it('keeps existing audio after quota denial and offers a recovery action', async () => {
    const { signal } = new AbortController();
    await saveOfflineTrack('member-a', track('a'), signal);
    vi.mocked(navigator.storage.estimate).mockResolvedValueOnce({ quota: 1, usage: 1 });
    await expect(saveOfflineTrack('member-a', track('b'), signal)).rejects.toThrow('Free browser storage');
    expect(await offlineInventory('member-a')).toMatchObject([{ key: 'scope-a:a' }]);
  });

  it('does not reclaim the offline page when the member changes during a save', async () => {
    localStorage.setItem('lumina:music:offline-storage-v2', JSON.stringify({ version: 2, storageId: 'member-a' }));
    const pending = saveOfflineTrack('member-a', track('a'), new AbortController().signal);
    localStorage.setItem('lumina:music:offline-storage-v2', JSON.stringify({ version: 2, storageId: 'member-b' }));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(lastOfflineOwner()).toBe('member-b');
    expect(await offlineInventory('member-a')).toEqual([]);
  });

  it('rejects interrupted transfers without replacing saved audio', async () => {
    const { signal } = new AbortController();
    await saveOfflineTrack('member-a', track('a'), signal);
    const short = audioResponse();
    short.headers.set('content-length', '256');
    vi.mocked(fetch).mockResolvedValueOnce(short);
    await expect(saveOfflineTrack('member-a', track('a'), signal)).rejects.toThrow('incomplete');
    expect(await offlineInventory('member-a')).toMatchObject([{ bytes: webmBytes().byteLength }]);
  });

  it('rejects bad audio responses clearly and keeps the existing saver signature compatible', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response('', { status: 404 }));
    await expect(saveOfflineTrack('member-a', track('missing'), new AbortController().signal)).rejects.toThrow('HTTP 404');
  });

  it('keeps a browser-playable source and adds only the explicit download permission query', async () => {
    const source = audioResponse();
    source.headers.set('content-length', String(webmBytes().length));
    vi.mocked(fetch).mockResolvedValueOnce(source);
    await saveOfflineTrack('member-a', track('native'), new AbortController().signal);
    expect(new Uint8Array((await offlineTrack('member-a', 'native'))!.audio)).toEqual(webmBytes());

    expect(fetch).toHaveBeenCalledWith('/api/music/tracks/native/audio?download=true', expect.objectContaining({ credentials: 'same-origin' }));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await offlineTrack('member-a', 'native'))?.track).toMatchObject({ codec: 'opus', sample_rate: 48_000, channels: 2 });
  });

  it('saves a verified PCM WAV for an unsupported source and records delivered format metadata', async () => {
    const unsupported = { ...track('alac'), codec: 'alac', sample_rate: 44_100, bit_depth: 16 };
    vi.mocked(fetch).mockResolvedValueOnce(audioResponse(wavBytes(), 'audio/wav'));

    await saveOfflineTrack('member-a', unsupported, new AbortController().signal);

    expect(fetch).toHaveBeenCalledWith('/api/music/tracks/alac/audio?format=wav&download=true', expect.objectContaining({ credentials: 'same-origin' }));
    expect(fetch).toHaveBeenCalledTimes(1);
    const saved = await offlineTrack('member-a', 'alac');
    expect(saved?.compatible).toBe(true);
    expect(saved?.track).toMatchObject({ codec: 'pcm_s24le', sample_rate: 96_000, bit_depth: 24, channels: 2 });
    expect([...new Uint8Array(saved!.audio).slice(0, 4)]).toEqual([...new TextEncoder().encode('RIFF')]);
  });

  it.each([
    ['ordinary', wavBytes(48_000, 2, 32, 3)],
    ['extensible', wavBytes(48_000, 2, 32, 0xfffe, 3)],
  ])('records %s IEEE float WAV deliveries truthfully', async (id, bytes) => {
    vi.mocked(fetch).mockResolvedValueOnce(audioResponse(bytes, 'audio/wav'));

    await saveOfflineTrack('member-a', { ...track(id), codec: 'alac' }, new AbortController().signal);

    expect((await offlineTrack('member-a', id))?.track).toMatchObject({
      codec: 'pcm_f32le', sample_rate: 48_000, bit_depth: 32, channels: 2,
    });
  });

  it('rejects a WAV format it cannot label as playable PCM', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(audioResponse(wavBytes(48_000, 2, 16, 6), 'audio/wav'));

    await expect(saveOfflineTrack(
      'member-a', { ...track('unsupported-wav'), codec: 'alac' }, new AbortController().signal,
    )).rejects.toThrow(/no valid PCM format metadata/i);
    expect(await offlineOwners()).toEqual([]);
  });

  it.each([401, 403])('does not request a compatibility copy after an HTTP %s denial', async (status) => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response('', { status }));

    await expect(saveOfflineTrack('member-a', track('denied'), new AbortController().signal)).rejects.toThrow(`HTTP ${status}`);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await offlineOwners()).toEqual([]);
  });

  it('rejects malformed native and compatibility data instead of labeling it playable', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(audioResponse(new Uint8Array([1, 2, 3])))
      .mockResolvedValueOnce(audioResponse(new Uint8Array([4, 5, 6]), 'audio/wav'));

    await expect(saveOfflineTrack('member-a', track('broken'), new AbortController().signal)).rejects.toThrow(/compatible WAV.*malformed/i);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await offlineOwners()).toEqual([]);
  });

  it('rejects credential-bearing audio URLs before making a request', async () => {
    const secret = { ...track('secret'), audio_url: '/api/music/tracks/secret/audio?sig=private' };
    await expect(saveOfflineTrack('member-a', secret, new AbortController().signal)).rejects.toThrow(/without credentials/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('aborts a stale owner download before it can write', async () => {
    let resolve: ((response: Response) => void) | undefined;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>((done) => { resolve = done; }));
    const controller = new AbortController();
    bindMusicStorage('old-owner', 'scope-old');
    const saving = saveOfflineTrack('old-owner', track('slow'), controller.signal);
    controller.abort();
    resolve?.(audioResponse());

    await expect(saving).rejects.toMatchObject({ name: 'AbortError' });
    expect(await offlineOwners()).toEqual([]);
  });

  it('rejects a response above the 128 MiB limit before storing anything', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(new Uint8Array([1]), {
      status: 200,
      headers: { 'Content-Length': String(MAX_OFFLINE_AUDIO_BYTES + 1) },
    }));
    await expect(saveOfflineTrack('member-a', track('large'), new AbortController().signal)).rejects.toThrow('128 MiB');
    expect(await offlineOwners()).toEqual([]);
  });

  it('honors cancellation before a body is read', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(saveOfflineTrack('member-a', track('cancelled'), controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(await offlineOwners()).toEqual([]);
  });

  it('waits for the service worker readiness acknowledgement', async () => {
    const worker = {
      postMessage: vi.fn((_message: unknown, ports?: MessagePort[]) => {
        setTimeout(() => ports?.[0]?.postMessage({ type: 'OFFLINE_SHELL_READY' }), 0);
      }),
    } as unknown as ServiceWorker;
    const serviceWorkers = new EventTarget() as ServiceWorkerContainer;
    const registration = { active: worker, update: vi.fn(async () => undefined) } as unknown as ServiceWorkerRegistration;
    Object.defineProperty(serviceWorkers, 'register', { value: vi.fn(async () => registration) });
    Object.defineProperty(serviceWorkers, 'ready', { value: Promise.resolve(registration) });
    Object.defineProperty(serviceWorkers, 'controller', { value: worker });
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: serviceWorkers });
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });

    await enableOfflineShell();
    expect(vi.mocked(serviceWorkers.register)).toHaveBeenCalledWith('/music-sw.js', { scope: '/' });
    expect(worker.postMessage).toHaveBeenCalled();
  });
});

it('cancels an old download and preserves the new offline launch owner', async () => {
  vi.resetModules();
  const { bindMusicStorage, bindOfflineMusicOwner } = await import('./musicOfflineStore');
  const offline = await import('./musicOffline');
  bindMusicStorage('member-a', 'scope-a');
  bindOfflineMusicOwner('member-a');
  const pending = offline.saveOfflineTrack('member-a', track('a'), new AbortController().signal);
  bindMusicStorage('member-b', 'scope-b');
  bindOfflineMusicOwner('member-b');
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(await offline.offlineOwners()).toEqual([]);
  expect(offline.lastOfflineOwner()).toBe('scope-b');
  bindOfflineMusicOwner(null);
  expect(offline.lastOfflineOwner()).toBeNull();
});

it('keeps saves enabled after another tab removes the last track but cancels them on member change', async () => {
  vi.resetModules();
  const { bindMusicStorage, bindOfflineMusicOwner } = await import('./musicOfflineStore');
  const offline = await import('./musicOffline');
  bindMusicStorage('member-a', 'scope-a');
  bindOfflineMusicOwner('member-a');
  const { signal } = new AbortController();
  await offline.saveOfflineTrack('member-a', track('a'), signal);
  await offline.removeOfflineTrack('member-a', 'a');
  window.dispatchEvent(new StorageEvent('storage', { key: 'lumina:music:offline-storage-v2', oldValue: JSON.stringify({ version: 2, storageId: 'member-a' }) }));
  await offline.saveOfflineTrack('member-a', track('b'), signal);
  expect(await offline.offlineTrackCount('member-a')).toBe(1);
  const pending = offline.saveOfflineTrack('member-a', track('c'), signal);
  const key = 'lumina:music:active-storage-v2';
  const value = JSON.stringify({ version: 2, storageId: 'member-b' });
  localStorage.setItem(key, value);
  window.dispatchEvent(new StorageEvent('storage', { key, newValue: value }));
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  bindOfflineMusicOwner(null);
});
