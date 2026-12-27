// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { MusicEngineState, MusicSource } from './musicEngine';
import type { MusicSharedSnapshot } from './musicSharedSession';
import type { MusicTrack } from './musicTypes';

const mocks = vi.hoisted(() => ({
  forgetCast: vi.fn(),
  restoreCast: vi.fn(),
  queues: [] as MusicTrack[][],
  getQueue: vi.fn(),
  progress: vi.fn().mockResolvedValue(undefined),
  stopCast: vi.fn().mockResolvedValue(undefined),
  engines: [] as FakeController[],
  streams: [] as FakeController[],
  getShared: vi.fn(),
  putShared: vi.fn(),
  undoShared: vi.fn(),
  castControl: vi.fn(),
  castStatus: vi.fn(),
  offline: vi.fn(),
  preview: vi.fn(),
  cast: vi.fn(),
}));

class FakeApiRequestError extends Error {
  public constructor(public status: number, message: string, public body?: unknown) { super(message); }
}

class FakeController {
  public state: MusicEngineState = { index: -1, position: 0, duration: 0, playing: false, loading: false, error: null };
  public queue: MusicSource[] = [];
  public readonly play = vi.fn(async (queue: MusicSource[], index = 0, position = 0) => {
    this.queue = queue;
    this.emit({ index, position, duration: 100, playing: true, loading: false, error: null, playbackMode: 'native' });
  });
  public readonly pause = vi.fn();
  public readonly resume = vi.fn(async () => { this.emit({ playing: true }); });
  public readonly seek = vi.fn(async (position: number) => { this.emit({ position }); });
  public readonly next = vi.fn(async () => undefined);
  public readonly previous = vi.fn(async () => undefined);
  public readonly setVolume = vi.fn();
  public readonly setGain = vi.fn();
  public readonly setRepeat = vi.fn();
  public readonly setCrossfade = vi.fn();
  public readonly replaceUpcoming = vi.fn((queue: MusicSource[], repeat?: string) => {
    this.queue = queue;
    if (repeat) this.setRepeat(repeat);
  });
  public readonly dispose = vi.fn();

  public constructor(public readonly options: { onChange: (state: MusicEngineState) => void; onNaturalEnd?: () => void; getAudio?: (source: MusicSource, signal: AbortSignal, report?: (input: 'saved' | Headers) => void) => Promise<ArrayBuffer> }) {}
  public getState() { return { ...this.state }; }
  public emit(patch: Partial<MusicEngineState>) { this.state = { ...this.state, ...patch }; this.options.onChange({ ...this.state }); }
}

class FakeEngine extends FakeController {
  public constructor(options: ConstructorParameters<typeof FakeController>[0]) { super(options); mocks.engines.push(this); }
}

class FakeStream extends FakeController {
  public constructor(options: ConstructorParameters<typeof FakeController>[0]) { super(options); mocks.streams.push(this); }
}

class FakeAudioContext {
  public sampleRate = 96_000;
  public state = 'running';
  public resume = vi.fn().mockResolvedValue(undefined);
}

vi.mock('../../api', () => ({
  ApiRequestError: FakeApiRequestError,
  requestJson: (path: string, options?: RequestInit) => {
    if (path === '/api/me/music-session') return mocks.getShared(path);
    if (path === '/api/me/music-session/undo') return mocks.undoShared(path, options);
    return Promise.resolve({});
  },
  getMusicQueue: mocks.getQueue,
  getContextualMusicMix: mocks.preview,
  updatePlaybackProgress: mocks.progress,
  controlMusicCast: mocks.castControl,
  getMusicCastStatus: mocks.castStatus,
}));
vi.mock('./musicOffline', () => ({ offlineTrack: mocks.offline }));
vi.mock('./musicCastSession', () => ({ stopMusicCast: mocks.stopCast, forgetMusicCast: mocks.forgetCast, restoreSharedMusicCast: mocks.restoreCast, musicCast: mocks.cast }));
vi.mock('./musicSharedSession', async (importOriginal) => ({
  ...await importOriginal<typeof import('./musicSharedSession')>(), putMusicSharedSession: mocks.putShared,
}));
vi.mock('./musicEngine', () => ({ MusicPlaybackEngine: FakeEngine, MAX_AUDIO_BYTES: 8, MAX_DECODED_AUDIO_BYTES: 128 * 1024 * 1024 }));
vi.mock('./musicStream', () => ({ MusicStream: FakeStream }));

const track = (id: string, fields: Partial<MusicTrack> = {}): MusicTrack => ({
  id,
  title: id,
  artist: 'Artist',
  album_artist: 'Artist',
  album: 'Album',
  album_id: 'album-1',
  artist_id: 'artist-1',
  number: 1,
  disc: 1,
  duration: 100,
  artwork_url: null,
  audio_url: `/api/music/tracks/${id}/audio`,
  codec: 'flac',
  sample_rate: 96_000,
  bit_depth: 24,
  channels: 2,
  gain_db: null,
  genres: [],
  edited: false,
  ...fields,
});

async function loadSession() {
  const offline = await import('./musicOfflineStore');
  offline.bindMusicStorage('member', 'scope-member');
  return import('./musicPlayerSession');
}

beforeEach(() => {
  vi.resetModules();
  mocks.getQueue.mockReset();
  mocks.undoShared.mockReset();
  mocks.preview.mockReset();
  mocks.cast.mockReset().mockReturnValue(null);
  localStorage.removeItem('lumina:music:continuation');
  mocks.progress.mockReset().mockResolvedValue(undefined);
  mocks.stopCast.mockReset().mockResolvedValue(undefined);
  mocks.forgetCast.mockReset();
  mocks.restoreCast.mockReset();
  mocks.castControl.mockReset().mockResolvedValue({});
  mocks.castStatus.mockReset();
  mocks.offline.mockReset().mockResolvedValue(undefined);
  mocks.engines.length = 0;
  mocks.streams.length = 0;
  mocks.getShared.mockReset().mockResolvedValue({ revision: 0, queue: [], current_index: null, position_seconds: 0, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
  mocks.putShared.mockReset().mockResolvedValue({ revision: 1, queue: [], current_index: null, position_seconds: 0, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
  vi.stubGlobal('AudioContext', FakeAudioContext);
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
});

describe('musicSession', () => {
  it('asks before replacing only an edited queue or a nonplayable request', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    const first = track('first');
    const snapshot: MusicSharedSnapshot = { revision: 2, queue: [first], current_index: 0, position_seconds: 0,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0,
      entries: [{ kind: 'track', item_id: first.id }] };
    session.applyMusicSharedSnapshot({ ...snapshot, queue_edited: false, undo_summary: 'Reordered queue' });
    expect(session.requiresMusicQueueReplacementConfirmation('member')).toBe(false);
    session.applyMusicSharedSnapshot({ ...snapshot, queue_edited: true });
    expect(session.requiresMusicQueueReplacementConfirmation('member')).toBe(true);
    session.applyMusicSharedSnapshot({ ...snapshot, queue_edited: false,
      entries: [{ kind: 'acquisition', request_id: '11111111-1111-4111-8111-111111111111', state: 'playable' }] });
    expect(session.requiresMusicQueueReplacementConfirmation('member')).toBe(false);
    session.applyMusicSharedSnapshot({ ...snapshot, queue_edited: false,
      entries: [{ kind: 'acquisition', request_id: '11111111-1111-4111-8111-111111111111', state: 'failed' }] });
    expect(session.requiresMusicQueueReplacementConfirmation('member')).toBe(false);
    session.applyMusicSharedSnapshot({ ...snapshot, queue_edited: false,
      entries: [{ kind: 'acquisition', request_id: '11111111-1111-4111-8111-111111111111', state: 'awaiting_import' }] });
    expect(session.requiresMusicQueueReplacementConfirmation('member')).toBe(true);
    session.applyMusicSharedSnapshot({ ...snapshot, queue_edited: false });
    expect(session.requiresMusicQueueReplacementConfirmation('member')).toBe(false);
    expect(session.requiresMusicQueueReplacementConfirmation('other')).toBe(false);
  });

  it('keeps the replacement decision unchanged when Play next fails', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    mocks.putShared.mockRejectedValueOnce(new Error('network unavailable'));
    await expect(session.playAlbumNext('member', ['first'])).rejects.toThrow('network unavailable');
    expect(session.musicSession().queueEdited).toBe(false);
    expect(session.requiresMusicQueueReplacementConfirmation('member')).toBe(false);
  });

  it('resets edit evidence for a new owner and fresh playback, then adopts an undo snapshot', async () => {
    const session = await loadSession();
    const first = track('first');
    session.setMusicOwner('member');
    session.applyMusicSharedSnapshot({ revision: 2, queue: [first], current_index: 0, position_seconds: 0,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0, queue_edited: true });
    expect(session.musicSession().queueEdited).toBe(true);
    session.setMusicOwner('other');
    expect(session.musicSession().queueEdited).toBe(false);
    mocks.getQueue.mockResolvedValue([first]);
    await session.playMusic('other', { item_ids: [first.id] });
    expect(session.musicSession().queueEdited).toBe(false);
    session.applyMusicSharedSnapshot({ revision: 3, queue: [first], current_index: 0, position_seconds: 0,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0, queue_edited: true });
    // Undo is a normal shared restore and its authoritative snapshot clears the edit marker.
    session.applyMusicSharedSnapshot({ revision: 4, queue: [first], current_index: 0, position_seconds: 0,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0, queue_edited: false });
    expect(session.musicSession().queueEdited).toBe(false);
  });

  it('keeps continuation off by default and stores the opt-in on this device', async () => {
    const session = await loadSession();
    expect(session.musicSession().continuation).toBe(false);
    session.setMusicContinuation(true);
    expect(localStorage.getItem('lumina:music:continuation')).toBe('true');
    session.setMusicContinuation(false);
    expect(session.musicSession().continuation).toBe(false);
  });

  it('continues only at natural end, appends with CAS, and preserves the completed checkpoint until next starts', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    const original = track('first'), generated = track('generated');
    let revision = 0;
    mocks.putShared.mockImplementation(async (body) => ({ revision: ++revision, queue: body.entries?.some((entry: { item_id?: string }) => entry.item_id === 'generated') ? [original, generated] : [original],
      current_index: body.current_index, position_seconds: body.position_seconds, repeat: body.repeat, shuffle: body.shuffle,
      active_output: { kind: 'browser' }, updated_at: null, removed_count: 0,
      entries: (body.entries ?? []).map((entry: { item_id?: string }) => ({ ...entry, state: 'playable', tracks: [entry.item_id === 'generated' ? generated : original] })), entry_index: body.entry_index, unavailable_policy: 'skip' }));
    mocks.preview.mockResolvedValue({ items: [{ ...generated, reason: { code: 'same_artist', artist_id: 'artist-1' } }] });
    session.setMusicContinuation(true);
    await session.playMusicQueue([original]);
    await session.syncMusicSharedSession();
    const player = mocks.engines.at(-1)!;
    player.emit({ position: 100, playing: false });
    player.options.onNaturalEnd?.();
    await vi.waitFor(() => expect(player.next).toHaveBeenCalledOnce());
    expect(mocks.preview).toHaveBeenCalledWith('track', 'first', ['first'], expect.any(AbortSignal));
    const body = mocks.putShared.mock.calls.at(-1)![0];
    expect(body.position_seconds).toBe(100);
    expect(body.current_index).toBe(0);
    expect(body.entries[1].provenance).toEqual({ source: 'contextual_mix', reason: 'same_artist' });
  });

  it.each(['stop', 'handoff'] as const)('discards a delayed continuation after %s', async (action) => {
    const session = await loadSession();
    session.setMusicOwner('member'); await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    const original = track('first');
    mocks.putShared.mockImplementation(async (body) => ({ revision: body.base_revision + 1, queue: [original], current_index: 0, position_seconds: body.position_seconds,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0, entries: [{ kind: 'track', item_id: 'first', state: 'playable', tracks: [original] }], entry_index: 0 }));
    let resolve!: (value: unknown) => void;
    mocks.preview.mockReturnValue(new Promise((done) => { resolve = done; }));
    session.setMusicContinuation(true); await session.playMusicQueue([original]); await session.syncMusicSharedSession();
    const player = mocks.engines.at(-1)!;
    player.emit({ position: 100, playing: false }); player.options.onNaturalEnd?.();
    await vi.waitFor(() => expect(mocks.preview).toHaveBeenCalledOnce());
    if (action === 'stop') await session.closeMusic(); else session.cancelMusicContinuation();
    const writes = mocks.putShared.mock.calls.length;
    resolve({ items: [{ ...track('late'), reason: { code: 'same_artist', artist_id: 'artist-1' } }] });
    await new Promise((done) => setTimeout(done, 0));
    expect(mocks.putShared).toHaveBeenCalledTimes(writes);
    expect(player.next).not.toHaveBeenCalled();
  });

  it('clears the acknowledged revision when Stop supersedes an issued continuation write', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    const original = track('first'), generated = track('generated');
    let finishAppend: (() => void) | undefined;
    mocks.putShared.mockImplementation(async (body) => {
      const hasRecommendation = body.entries?.some((entry: { item_id?: string }) => entry.item_id === generated.id);
      if (hasRecommendation) await new Promise<void>((resolve) => { finishAppend = resolve; });
      return {
        revision: body.base_revision + 1,
        queue: hasRecommendation ? [original, generated] : body.item_ids.length ? [original] : [],
        current_index: body.current_index, position_seconds: body.position_seconds, repeat: 'off', shuffle: false,
        active_output: { kind: 'browser' }, updated_at: null, removed_count: 0, entry_index: body.entry_index,
      };
    });
    mocks.preview.mockResolvedValue({ items: [{ ...generated, reason: { code: 'same_artist', artist_id: 'artist-1' } }] });
    session.setMusicContinuation(true);
    await session.playMusicQueue([original]);
    await session.syncMusicSharedSession();
    const player = mocks.engines.at(-1)!;
    player.emit({ position: 100, playing: false });
    player.options.onNaturalEnd?.();
    await vi.waitFor(() => expect(finishAppend).toBeTypeOf('function'));
    const appendRevision = session.musicSession().sharedRevision!;
    const stopped = session.closeMusic();
    finishAppend?.();
    await stopped;
    const firstClear = mocks.putShared.mock.calls.find(([body]) => body.item_ids.length === 0)?.[0];
    expect(firstClear).toMatchObject({ base_revision: appendRevision + 1, item_ids: [] });
    expect(session.musicSession().queue).toEqual([]);
    expect(player.next).not.toHaveBeenCalled();
  });

  it('does not start recommendations when another client wins the session revision', async () => {
    const session = await loadSession();
    session.setMusicOwner('member'); await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    const original = track('first');
    const server = { revision: 9, queue: [original], current_index: 0, position_seconds: 100, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 };
    mocks.putShared.mockImplementation(async (body) => {
      if (body.entries?.some((entry: { item_id?: string }) => entry.item_id === 'generated')) throw new FakeApiRequestError(409, 'conflict', { detail: { code: 'music_session_conflict', session: server } });
      return { ...server, revision: body.base_revision + 1, entries: [{ kind: 'track', item_id: 'first', state: 'playable', tracks: [original] }], entry_index: 0 };
    });
    mocks.preview.mockResolvedValue({ items: [{ ...track('generated'), reason: { code: 'same_artist', artist_id: 'artist-1' } }] });
    session.setMusicContinuation(true); await session.playMusicQueue([original]); await session.syncMusicSharedSession();
    const player = mocks.engines.at(-1)!;
    player.emit({ position: 100, playing: false }); player.options.onNaturalEnd?.();
    await vi.waitFor(() => expect(session.musicSession().sharedConflict?.revision).toBe(9));
    expect(player.next).not.toHaveBeenCalled();
  });

  it.each(['wait', 'repeat', 'offline', 'remote'] as const)('suppresses continuation for %s', async (blocker) => {
    const session = await loadSession(); session.setMusicOwner('member');
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    const first = track('first');
    const snapshot: MusicSharedSnapshot = { revision: 3, queue: [first], current_index: 0, position_seconds: 0,
      repeat: blocker === 'repeat' ? 'one' : 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0,
      entries: [{ kind: 'track', item_id: 'first', state: 'playable', tracks: [first] }, ...(blocker === 'wait' ? [{ kind: 'acquisition' as const, request_id: '11111111-1111-4111-8111-111111111111', state: 'awaiting_import' as const }] : [])], entry_index: 0, unavailable_policy: blocker === 'wait' ? 'wait' : 'skip' };
    session.applyMusicSharedSnapshot(snapshot); mocks.putShared.mockResolvedValue({ ...snapshot, revision: 4 });
    session.setMusicContinuation(true); await session.toggleMusic(); await session.syncMusicSharedSession();
    if (blocker === 'offline') Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    if (blocker === 'remote') mocks.cast.mockReturnValue({ owner: 'member' });
    const player = mocks.engines.at(-1)!; player.emit({ position: 100, playing: false }); player.options.onNaturalEnd?.();
    await new Promise((done) => setTimeout(done, 0));
    expect(mocks.preview).not.toHaveBeenCalled();
  });

  it('removes only upcoming generated entries and keeps manual duplicate occurrences', async () => {
    const session = await loadSession(); session.setMusicOwner('member');
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    const manual = track('same'), rec = track('recommendation');
    const snapshot: MusicSharedSnapshot = { revision: 3, queue: [manual, manual, rec], current_index: 0, position_seconds: 12,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0, entry_index: 0,
      entries: [{ kind: 'track', item_id: 'same' }, { kind: 'track', item_id: 'same' },
        { kind: 'track', item_id: 'recommendation', provenance: { source: 'contextual_mix', reason: 'same_artist' } }] };
    session.applyMusicSharedSnapshot(snapshot);
    mocks.putShared.mockResolvedValue({ ...snapshot, revision: 4, queue: [manual, manual], entries: snapshot.entries!.slice(0, 2) });
    await session.removeUpcomingMusicRecommendations();
    expect(mocks.putShared).toHaveBeenCalledWith(expect.objectContaining({ base_revision: 3, position_seconds: 12, entries: [{ kind: 'track', item_id: 'same' }, { kind: 'track', item_id: 'same' }] }));
    expect(session.musicSession().queue).toEqual([manual, manual]);
  });

  it('restores only a bounded, same-origin queue with finite state', async () => {
    const good = track('safe-id');
    localStorage.setItem('lumina:music:queue:scope-member', JSON.stringify({ owner: 'scope-member', storageScope: 2, origin: location.origin, queue: [good], index: 9, position: 42, revision: null }));
    const session = await loadSession();
    session.setMusicOwner('member');
    expect(session.musicSession()).toMatchObject({ queue: [good], playback: { index: 0, position: 42 }, mode: 'gapless' });

    session.setMusicOwner(null);
    localStorage.setItem('lumina:music:queue:scope-member', JSON.stringify({ owner: 'scope-member', origin: location.origin, queue: [{ ...good, audio_url: 'https://example.test/private.flac' }], index: 0, position: Infinity, revision: null }));
    session.setMusicOwner('member');
    expect(session.musicSession().queue).toEqual([]);
  });

  it('discards an unowned checkpoint without writing its queue to the server', async () => {
    localStorage.setItem('lumina:music:queue:member', JSON.stringify({ queue: [track('old')], index: 0, position: 12, revision: 2, dirty: true }));
    const session = await loadSession();
    session.setMusicOwner('member');
    expect(session.musicSession().queue).toEqual([]);
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    expect(mocks.putShared).not.toHaveBeenCalled();
  });

  it('syncs a current offline checkpoint with a null base to an empty shared session', async () => {
    const local = track('local');
    localStorage.setItem('lumina:music:queue:scope-member', JSON.stringify({ owner: 'scope-member', storageScope: 2, origin: location.origin, queue: [local], index: 0, position: 12, revision: null, dirty: true }));
    mocks.putShared.mockResolvedValue({ revision: 1, queue: [local], current_index: 0, position_seconds: 12, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
    const session = await loadSession();
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(mocks.putShared).toHaveBeenCalledWith(expect.objectContaining({ base_revision: 0, position_seconds: 12, item_ids: ['local'] })));
    expect(session.musicSession().sharedRevision).toBe(1);
  });

  it('keeps an untouched cached queue provisional when the server has a canonical session', async () => {
    const local = track('local');
    const server = track('server');
    localStorage.setItem('lumina:music:queue:member', JSON.stringify({ owner: 'member', origin: location.origin, queue: [local], index: 0, position: 25, revision: 2, repeat: 'off', shuffle: false, dirty: false }));
    mocks.getShared.mockResolvedValue({ revision: 3, queue: [server], current_index: 0, position_seconds: 4, repeat: 'all', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
    const session = await loadSession();
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(session.musicSession().queue).toEqual([server]));
    expect(session.musicSession().playback.playing).toBe(false);
    expect(mocks.putShared).not.toHaveBeenCalled();
    session.pauseMusic();
    await vi.waitFor(() => expect(mocks.progress).toHaveBeenCalledWith('server', expect.objectContaining({ position_seconds: 4, playing: false }), { keepalive: true }));
  });

  it('restores the paused duplicate occurrence without malformed speaker controls', async () => {
    mocks.getShared.mockResolvedValue({ revision: 3, queue: [track('a'), track('a')], current_index: 1,
      position_seconds: 7, repeat: 'off', shuffle: false, active_output: { kind: 'sonos', ticket_id: 'old', speaker_id: 'room' } });
    const session = await loadSession();
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(3));
    expect(session.musicSession().playback).toMatchObject({ index: 1, position: 7, playing: false });
    expect(mocks.restoreCast).not.toHaveBeenCalled();
  });

  it('ignores a late speaker restore after sign-out and re-entry as the same member', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    let finish!: (value: MusicSharedSnapshot) => void;
    mocks.getShared.mockReturnValueOnce(new Promise<MusicSharedSnapshot>((resolve) => { finish = resolve; }));
    const pending = session.restoreMusicSharedSession('member');
    session.setMusicOwner(null);
    session.setMusicOwner('member');
    finish({ revision: 5, queue: [track('stale')], current_index: 0, position_seconds: 4, repeat: 'off', shuffle: false,
      active_output: { kind: 'sonos', ticket_id: 'old', speaker_id: 'room', queue_indices: [0] }, updated_at: null, removed_count: 0 });
    await pending;
    expect(session.musicSession().queue).toEqual([]);
    expect(mocks.restoreCast).not.toHaveBeenCalled();
  });

  it('restores Sonos only from the authenticated shared session and keeps its ticket out of queue storage', async () => {
    mocks.getShared.mockResolvedValue({ revision: 3, queue: [track('server')], current_index: 0, position_seconds: 4, repeat: 'off', shuffle: false,
      active_output: { kind: 'sonos', ticket_id: 'server_ticket', speaker_id: 'speaker', queue_indices: [0] }, updated_at: null, removed_count: 0 });
    const session = await loadSession();
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(mocks.restoreCast).toHaveBeenCalledWith(expect.objectContaining({ owner: 'member', ticket: 'server_ticket', playing: false, queueIndices: [0] })));
    expect(mocks.getShared).toHaveBeenCalled();
    expect(localStorage.getItem('lumina:music:queue:scope-member') ?? '').not.toContain('server_ticket');
    session.setMusicOwner(null);
    expect(mocks.forgetCast).toHaveBeenCalledWith('member');
  });

  it('discards an output acknowledgement that arrives after a member switch', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    const queue = [track('a')];
    mocks.putShared.mockResolvedValue({ revision: 1, queue, current_index: 0, position_seconds: 0,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
    await session.playMusicQueue(queue);
    await session.syncMusicSharedSession();
    mocks.cast.mockReturnValue({ owner: 'member', ticket: 'old' });
    let finish!: () => void;
    mocks.putShared.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ revision: 42 });
    }));
    const pending = session.acknowledgeMusicBrowserOutput('old');
    session.setMusicOwner('next');
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    finish();
    await expect(pending).rejects.toThrow('output changed');
    expect(session.musicSession().sharedRevision).toBe(0);
    expect(localStorage.getItem('lumina:music:queue:next') ?? '').not.toContain('42');
  });

  it('rejects a checkpoint copied from another member before server restoration', async () => {
    const session = await loadSession();
    mocks.getShared.mockResolvedValueOnce({ revision: 3, queue: [track('private')], current_index: 0, position_seconds: 12,
      repeat: 'one', shuffle: false, active_output: { kind: 'browser' } });
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(3));
    localStorage.setItem('lumina:music:queue:next', localStorage.getItem('lumina:music:queue:member')!);
    session.setMusicOwner('next');
    expect(session.musicSession()).toMatchObject({ owner: 'next', queue: [], repeat: 'off', sharedRevision: null });
    session.setMusicOwner(null);
  });

  it('preserves a local rewind when its session revision still matches', async () => {
    const local = track('local');
    localStorage.setItem('lumina:music:queue:scope-member', JSON.stringify({ owner: 'scope-member', storageScope: 2, origin: location.origin, queue: [local], index: 0, position: 12, revision: 3, repeat: 'off', shuffle: false, dirty: true }));
    mocks.getShared.mockResolvedValue({ revision: 3, queue: [local], current_index: 0, position_seconds: 40, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
    mocks.putShared.mockResolvedValue({ revision: 4, queue: [local], current_index: 0, position_seconds: 12, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
    const session = await loadSession();
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(mocks.putShared).toHaveBeenCalledWith(expect.objectContaining({ base_revision: 3, position_seconds: 12, item_ids: ['local'] })));
    expect(session.musicSession().sharedRevision).toBe(4);
  });

  it('disposes playback and forgets speaker controls when another tab switches members', async () => {
    const session = await loadSession();
    mocks.getQueue.mockResolvedValue([track('private')]);
    await session.playMusic('member', { item_ids: ['private'] });
    expect(session.musicSession().queue[0].id).toBe('private');
    const key = 'lumina:music:active-storage-v2';
    const value = JSON.stringify({ version: 2, storageId: 'next' });
    localStorage.setItem(key, value);
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: value }));
    expect(mocks.engines[0].dispose).toHaveBeenCalled();
    expect(mocks.forgetCast).toHaveBeenCalledWith('member');
    expect(session.musicSession()).toMatchObject({ owner: null, queue: [], playback: { playing: false } });
    expect(localStorage.getItem(key)).toBe(value);
  });

  it('never autoplays an async queue that returns after the member changes', async () => {
    let resolve: ((queue: MusicTrack[]) => void) | undefined;
    mocks.getQueue.mockImplementation(() => new Promise<MusicTrack[]>((done) => { resolve = done; }));
    const session = await loadSession();
    const pending = session.playMusic('old-member', { item_ids: ['a'] });
    await vi.waitFor(() => expect(mocks.getQueue).toHaveBeenCalled());
    session.setMusicOwner('new-member');
    resolve?.([track('a')]);
    await pending;

    expect(mocks.engines[0].dispose).toHaveBeenCalled();
    expect(mocks.engines[0].play).not.toHaveBeenCalled();
    expect(session.musicSession().owner).toBe('new-member');
  });

  it.each([
    ['logout', null],
    ['member switch', 'new-member'],
  ])('does not fetch or start after a deferred speaker stop is invalidated by %s', async (_label, nextOwner) => {
    let finishStop: (() => void) | undefined;
    mocks.stopCast.mockImplementationOnce(() => new Promise<void>((resolve) => { finishStop = resolve; }));
    const session = await loadSession();

    const pending = session.playMusic('old-member', { item_ids: ['a'] });
    await vi.waitFor(() => expect(mocks.stopCast).toHaveBeenCalledWith('old-member'));
    session.setMusicOwner(nextOwner);
    finishStop?.();
    await pending;

    expect(mocks.getQueue).not.toHaveBeenCalled();
    expect(mocks.engines).toHaveLength(0);
    expect(session.musicSession().owner).toBe(nextOwner);
  });

  it('uses the cold owner when stopping speaker output before browser play and resume', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');

    await session.playMusicQueue([track('a')]);
    expect(mocks.stopCast).toHaveBeenLastCalledWith('member');

    session.pauseMusic();
    mocks.engines[0].emit({ playing: false });
    mocks.stopCast.mockClear();
    await session.toggleMusic();

    expect(mocks.stopCast).toHaveBeenCalledWith('member');
    expect(mocks.engines[0].resume).toHaveBeenCalledOnce();
  });

  it('routes repeat and future reordering without restarting the current controller', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    const queue = [track('a'), track('b'), track('c')];
    await session.playMusicQueue(queue);
    const controller = mocks.engines[0];
    const plays = controller.play.mock.calls.length;

    session.repeatMusic();
    session.repeatMusic();
    session.repeatMusic();
    expect(controller.setRepeat.mock.calls.slice(-3).map(([mode]) => mode)).toEqual(['all', 'one', 'off']);
    session.reorderMusic(1, 2);
    expect(controller.replaceUpcoming).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'a' }), expect.objectContaining({ id: 'c' }), expect.objectContaining({ id: 'b' }),
    ]);
    expect(controller.play).toHaveBeenCalledTimes(plays);
    expect(session.musicSession().queue.map(({ id }) => id)).toEqual(['a', 'c', 'b']);
    expect(session.musicSession().queueEdited).toBe(true);
  });

  it('changes upcoming occurrences even when the random permutation is unchanged, without restarting the current track', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    const first = track('a'), middle = track('b'), duplicate = track('a'), last = track('c');
    const entries = [first, middle, duplicate, last].map((track) => ({ kind: 'track' as const, item_id: track.id }));
    const snapshot: MusicSharedSnapshot = { revision: 5, queue: [first, middle, duplicate, last], current_index: 0, position_seconds: 48,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0,
      queue_generation: 5, occurrence_ids: ['first', 'middle', 'duplicate', 'last'], entries, entry_index: 0 };
    const shuffledEntries = [entries[0], entries[2], entries[3], entries[1]];
    const saved = { ...snapshot, revision: 7, queue: [first, duplicate, last, middle], shuffle: true,
      queue_generation: 7, occurrence_ids: ['first', 'duplicate', 'last', 'middle'], entries: shuffledEntries };
    session.applyMusicSharedSnapshot(snapshot);
    mocks.putShared.mockResolvedValueOnce({ ...snapshot, revision: 6, queue_generation: 6 });
    await session.toggleMusic();
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(6));
    const controller = mocks.engines[0];
    const plays = controller.play.mock.calls.length;
    controller.replaceUpcoming.mockClear();
    mocks.putShared.mockResolvedValueOnce(saved);
    vi.spyOn(Math, 'random').mockReturnValue(.999);

    expect(session.canShuffleUpcomingMusic()).toBe(true);
    expect(session.shuffleUpcomingMusic()).toBe(true);
    await vi.waitFor(() => expect(mocks.putShared).toHaveBeenLastCalledWith(expect.objectContaining({
      base_revision: 6, current_index: 0, position_seconds: 48, shuffle: true,
      item_ids: ['a', 'a', 'c', 'b'], occurrence_ids: ['first', 'duplicate', 'last', 'middle'],
    })));
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(7));

    expect(session.musicSession()).toMatchObject({ queue: [first, duplicate, last, middle], queueEdited: true,
      playback: { index: 0, position: 48 } });
    expect(controller.play).toHaveBeenCalledTimes(plays);
    expect(controller.replaceUpcoming).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'a' }), expect.objectContaining({ id: 'a' }),
      expect.objectContaining({ id: 'c' }), expect.objectContaining({ id: 'b' }),
    ], 'off');
  });

  it('rotates a two-track upcoming run when random selection preserves its input order', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    const a = track('a'), b = track('b'), c = track('c');
    const entries = [a, b, c].map((track) => ({ kind: 'track' as const, item_id: track.id }));
    const snapshot: MusicSharedSnapshot = { revision: 5, queue: [a, b, c], current_index: 0, position_seconds: 12,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0, entries, entry_index: 0 };
    session.applyMusicSharedSnapshot(snapshot);
    mocks.putShared.mockResolvedValue({ ...snapshot, revision: 6, queue: [a, c, b], shuffle: true,
      entries: [entries[0], entries[2], entries[1]] });
    vi.spyOn(Math, 'random').mockReturnValue(.999);

    expect(session.shuffleUpcomingMusic()).toBe(true);
    expect(session.musicSession().queue).toEqual([a, c, b]);
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(6));
  });

  it('caches logical-entry validation across repeated shuffle capability checks', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    const a = track('a'), b = track('b'), c = track('c');
    const entries = [a, b, c].map((track) => ({ kind: 'track' as const, item_id: track.id }));
    session.applyMusicSharedSnapshot({ revision: 5, queue: [a, b, c], current_index: 0, position_seconds: 0,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0, entries, entry_index: 0 });
    const every = vi.spyOn(entries, 'every');

    expect(session.canShuffleUpcomingMusic()).toBe(true);
    expect(session.canShuffleUpcomingMusic()).toBe(true);
    expect(every).toHaveBeenCalledOnce();
  });

  it('does not offer an upcoming shuffle for a request, speaker output, or fewer than two successors', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    const a = track('a'), b = track('b'), c = track('c');
    const base: MusicSharedSnapshot = { revision: 5, queue: [a, b, c], current_index: 0, position_seconds: 0,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0,
      entries: [{ kind: 'track', item_id: 'a' }, { kind: 'acquisition', request_id: '11111111-1111-4111-8111-111111111111', state: 'awaiting_import' },
        { kind: 'track', item_id: 'b' }, { kind: 'track', item_id: 'c' }], entry_index: 0 };
    session.applyMusicSharedSnapshot(base);
    expect(session.canShuffleUpcomingMusic()).toBe(false);
    expect(session.shuffleUpcomingMusic()).toBe(false);

    session.applyMusicSharedSnapshot({ ...base, queue: [a, b], entries: [{ kind: 'track', item_id: 'a' }, { kind: 'track', item_id: 'b' }] });
    expect(session.canShuffleUpcomingMusic()).toBe(false);

    session.applyMusicSharedSnapshot({ ...base, entries: [{ kind: 'track', item_id: 'a' }, { kind: 'track', item_id: 'b' }, { kind: 'track', item_id: 'c' }] });
    mocks.cast.mockReturnValue({ owner: 'member' });
    expect(session.canShuffleUpcomingMusic()).toBe(false);
  });

  it('ignores late refresh and expires Undo on a request with unchanged playable IDs', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    const a = track('a'), b = track('b');
    const snapshot: MusicSharedSnapshot = { revision: 5, queue: [a, b, a], current_index: 0, position_seconds: 48,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 };
    session.applyMusicSharedSnapshot(snapshot);
    let refresh!: (saved: MusicSharedSnapshot) => void;
    mocks.getShared.mockImplementationOnce(() => new Promise((resolve) => { refresh = resolve; }));
    const pending = session.refreshMusicSharedSession('member');
    const moved = { ...snapshot, queue: [a, a, b], revision: 6 };
    mocks.putShared.mockResolvedValueOnce(moved).mockResolvedValueOnce({ ...moved, revision: 7 });
    session.reorderMusic(2, 1);
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(6));
    refresh(snapshot);
    await pending;
    expect(session.musicSession()).toMatchObject({ queue: moved.queue, lastMove: { from: 2, to: 1 } });
    await session.enqueueMusicRequest('member', '11111111-1111-4111-8111-111111111111');
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(7));
    expect(session.musicSession().lastMove).toBeNull();
    session.undoMusicMove();
    expect(session.musicSession().queue).toEqual(moved.queue);
  });

  it('locks move and Undo until a recommendation append settles', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    const a = track('a'), b = track('b');
    const snapshot: MusicSharedSnapshot = { revision: 5, queue: [a, b, a], current_index: 0, position_seconds: 48,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 };
    session.applyMusicSharedSnapshot(snapshot);
    const c = track('c');
    let finish!: (saved: MusicSharedSnapshot) => void;
    mocks.putShared.mockResolvedValueOnce({ ...snapshot, revision: 6, queue: [a, a, b] })
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    session.reorderMusic(2, 1);
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(6));
    const pending = session.appendMusicMix('member', [{ ...c, reason: { code: 'same_artist', artist_id: 'artist-1' } }]);
    session.undoMusicMove();
    expect(session.musicSession().lastMove).toBeTruthy();
    session.reorderMusic(1, 2);
    expect(session.musicSession()).toMatchObject({ updatingRecommendations: true, queue: [a, a, b] });
    finish({ ...snapshot, revision: 7, queue: [a, a, b, c] });
    await pending;
    expect(session.musicSession()).toMatchObject({ updatingRecommendations: false, lastMove: null, queue: [a, a, b, c] });
  });

  it('checkpoints a rewind behind a duplicate move and consumes shared Undo paused without seeking', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    const a = track('a'), b = track('b');
    const snapshot: MusicSharedSnapshot = { revision: 5, queue: [a, b, a], current_index: 0, position_seconds: 48,
      occurrence_ids: ['first', 'middle', 'second'], queue_generation: 5, undo_summary: null,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 };
    session.applyMusicSharedSnapshot(snapshot);
    mocks.putShared.mockResolvedValue({ ...snapshot, revision: 6 });
    await session.toggleMusic();
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(6));
    const controller = mocks.engines[0];
    let acknowledge!: (saved: MusicSharedSnapshot) => void;
    const moved = { ...snapshot, revision: 7, queue: [a, a, b], occurrence_ids: ['first', 'second', 'middle'],
      queue_generation: 7, undo_summary: 'Reordered queue' };
    mocks.putShared.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }))
      .mockResolvedValue({ ...moved, revision: 8, position_seconds: 3 });
    mocks.undoShared.mockResolvedValue({ ...snapshot, revision: 9, queue_generation: 9, position_seconds: 3 });
    session.reorderMusic(2, 1);
    expect(mocks.putShared).toHaveBeenLastCalledWith(expect.objectContaining({ occurrence_ids: moved.occurrence_ids }));
    await session.seekMusic(3);
    session.undoMusicMove();
    session.undoMusicMove();
    expect(mocks.undoShared).not.toHaveBeenCalled();
    acknowledge(moved);
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(9));
    expect(mocks.putShared).toHaveBeenLastCalledWith(expect.objectContaining({
      base_revision: 7, occurrence_ids: moved.occurrence_ids, position_seconds: 3, entry_index: 0,
    }));
    expect(mocks.undoShared).toHaveBeenCalledExactlyOnceWith('/api/me/music-session/undo', {
      method: 'POST', body: JSON.stringify({ base_revision: 8, queue_generation: 7 }),
    });
    expect(session.musicSession()).toMatchObject({ queue: snapshot.queue, history: { summary: null },
      playback: { position: 3, playing: false } });
    expect(controller.seek).toHaveBeenCalledTimes(1);
    expect(controller.play).toHaveBeenCalledTimes(1);
  });

  it('does not undo a newer policy edit while a checkpoint drains', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    const snapshot: MusicSharedSnapshot = { revision: 5, queue: [track('a'), track('b')], current_index: 0, position_seconds: 12,
      occurrence_ids: ['first', 'second'], queue_generation: 4, undo_summary: 'Reordered queue',
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 };
    session.applyMusicSharedSnapshot({ ...snapshot, revision: 4 });
    mocks.putShared.mockResolvedValueOnce(snapshot);
    await session.toggleMusic();
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(5));
    let acknowledge!: (saved: MusicSharedSnapshot) => void;
    mocks.putShared.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }))
      .mockResolvedValue({ ...snapshot, revision: 7, queue_generation: 7, unavailable_policy: 'wait', undo_summary: 'Changed waiting policy' });
    await session.seekMusic(3);
    void session.checkpointMusic();
    expect(mocks.putShared).toHaveBeenLastCalledWith(expect.objectContaining({ position_seconds: 3 }));
    session.undoMusicMove();
    expect(session.musicSession().undoing).toBe(true);
    session.setMusicUnavailablePolicy('wait');
    acknowledge({ ...snapshot, revision: 6 });
    await vi.waitFor(() => expect(session.musicSession().undoing).toBe(false));
    expect(session.musicSession().history?.summary).toBe('Changed waiting policy');
    expect(mocks.undoShared).not.toHaveBeenCalled();
  });

  it('keeps duplicate identities across a conflict and asks before replacing unmatched IDs', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    const snapshot: MusicSharedSnapshot = { revision: 5, queue: [track('a'), track('b'), track('b')], current_index: 0, position_seconds: 12,
      occurrence_ids: ['first', 'middle', 'last'], queue_generation: 4,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 };
    session.applyMusicSharedSnapshot(snapshot);
    const conflict = (saved: MusicSharedSnapshot) => new FakeApiRequestError(409, 'Conflict', {
      detail: { code: 'music_session_conflict', session: saved },
    });
    mocks.putShared.mockRejectedValueOnce(conflict({ ...snapshot, revision: 6 }))
      .mockRejectedValueOnce(conflict({ ...snapshot, revision: 7, occurrence_ids: ['first', 'middle', 'new'] }))
      .mockResolvedValue({ ...snapshot, revision: 8, occurrence_ids: ['first', 'fresh', 'middle'] });
    session.reorderMusic(2, 1);
    await vi.waitFor(() => expect(session.musicSession().sharedConflict?.revision).toBe(6));
    await session.keepDeviceMusicSession();
    expect(mocks.putShared).toHaveBeenLastCalledWith(expect.objectContaining({ base_revision: 6, occurrence_ids: ['first', 'last', 'middle'] }));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    try {
      await session.keepDeviceMusicSession();
      expect(session.musicSession().sharedConflict?.revision).toBe(7);
      expect(mocks.putShared).toHaveBeenCalledTimes(2);
      await session.keepDeviceMusicSession();
      expect(mocks.putShared).toHaveBeenLastCalledWith(expect.objectContaining({
        base_revision: 7, occurrence_ids: ['first', null, 'middle'], item_ids: ['a', 'b', 'b'],
      }));
    } finally { confirm.mockRestore(); }
  });

  it('blocks Wait locally and leaves a refused shared Undo for explicit conflict resolution', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    const snapshot: MusicSharedSnapshot = { revision: 5, queue: [track('a')], current_index: 0, position_seconds: 8,
      occurrence_ids: ['album', 'song'], queue_generation: 4, undo_summary: 'Changed waiting policy',
      entries: [{ kind: 'acquisition', request_id: 'album', state: 'requested' }, { kind: 'track', item_id: 'a' }],
      entry_index: 1, unavailable_policy: 'wait',
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 };
    session.applyMusicSharedSnapshot(snapshot);
    session.undoMusicMove();
    expect(session.musicSession().message).toContain('Wait');
    expect(mocks.putShared).not.toHaveBeenCalled();
    const saved = { ...snapshot, unavailable_policy: 'skip' as const, revision: 6 };
    session.applyMusicSharedSnapshot({ ...saved, revision: 5 });
    mocks.putShared.mockResolvedValue(saved);
    mocks.undoShared.mockRejectedValue(new FakeApiRequestError(409, 'Conflict', {
      detail: { code: 'music_session_conflict', session: saved },
    }));
    session.undoMusicMove();
    await vi.waitFor(() => expect(session.musicSession().sharedConflict).toEqual(saved));
    session.undoMusicMove();
    expect(mocks.undoShared).toHaveBeenCalledExactlyOnceWith('/api/me/music-session/undo', {
      method: 'POST', body: JSON.stringify({ base_revision: 6, queue_generation: 4 }),
    });
    expect(mocks.putShared).toHaveBeenCalledTimes(1);
    session.useServerMusicSession();
    expect(session.musicSession().sharedConflict).toBeNull();
  });

  it('serializes an undo behind the move acknowledgment and retains a deliberate rewind', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    const a = track('a'), b = track('b');
    const snapshot: MusicSharedSnapshot = { revision: 5, queue: [a, b, a], current_index: 0, position_seconds: 48,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 };
    session.applyMusicSharedSnapshot(snapshot);
    mocks.putShared.mockResolvedValue({ ...snapshot, revision: 6 });
    await session.toggleMusic();
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(6));
    const controller = mocks.engines[0];
    let acknowledge!: (saved: MusicSharedSnapshot) => void;
    mocks.putShared.mockImplementationOnce(() => new Promise((resolve) => { acknowledge = resolve; }))
      .mockResolvedValue({ ...snapshot, revision: 8, position_seconds: 3 });
    session.reorderMusic(2, 1);
    expect(session.musicSession().lastMove?.summary).toContain('from position 3 to 2');
    expect(mocks.putShared).toHaveBeenLastCalledWith(expect.objectContaining({ base_revision: 6, item_ids: ['a', 'a', 'b'] }));
    await session.seekMusic(3);
    session.undoMusicMove();
    session.undoMusicMove();
    acknowledge({ ...snapshot, revision: 7, queue: [a, a, b] });
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(8));
    expect(mocks.putShared).toHaveBeenLastCalledWith(expect.objectContaining({
      base_revision: 7, item_ids: ['a', 'b', 'a'], current_index: 0, position_seconds: 3,
    }));
    expect(session.musicSession()).toMatchObject({ queue: [a, b, a], lastMove: null, playback: { index: 0, position: 3 } });
    expect(controller.play).toHaveBeenCalledTimes(1);
    expect(controller.seek).toHaveBeenCalledTimes(1);
  });

  it('keeps requests in place and requires an explicit choice after a stale move', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    const a = track('a'), b = track('b'), c = track('c');
    const request = { kind: 'acquisition' as const, request_id: '11111111-1111-4111-8111-111111111111', state: 'awaiting_import' as const };
    const snapshot: MusicSharedSnapshot = { revision: 2, queue: [a, b, a, c], current_index: 0, position_seconds: 7,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0,
      entries: [{ kind: 'track', item_id: 'a', state: 'playable' }, request,
        { kind: 'track', item_id: 'b', state: 'playable' }, { kind: 'track', item_id: 'a', state: 'playable' },
        request, { kind: 'track', item_id: 'c', state: 'playable' }], entry_index: 0 };
    session.applyMusicSharedSnapshot(snapshot);
    session.reorderMusic(2, 3);
    expect(mocks.putShared).not.toHaveBeenCalled();
    const server = { ...snapshot, revision: 3, position_seconds: 2 };
    mocks.putShared.mockRejectedValueOnce(new FakeApiRequestError(409, 'Conflict', {
      detail: { code: 'music_session_conflict', session: server },
    }));
    session.reorderMusic(2, 1);
    await vi.waitFor(() => expect(session.musicSession().sharedConflict).toEqual(server));
    expect(session.musicSession().sharedEntries).toMatchObject([
      { item_id: 'a' }, request, { item_id: 'a' }, { item_id: 'b' }, request, { item_id: 'c' },
    ]);
    session.undoMusicMove();
    await session.syncMusicSharedSession();
    expect(mocks.putShared).toHaveBeenCalledTimes(1);
    session.useServerMusicSession();
    expect(session.musicSession()).toMatchObject({ queue: snapshot.queue, playback: { position: 2 }, lastMove: null });
  });

  it('expires the inverse once playback reaches the moved occurrence', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    await session.playMusicQueue([track('a'), track('b'), track('a')]);
    session.reorderMusic(2, 1);
    const controller = mocks.engines[0];
    controller.emit({ index: 1, position: 6 });
    session.undoMusicMove();
    expect(session.musicSession().lastMove).toBeNull();
    expect(session.musicSession().queue.map(({ id }) => id)).toEqual(['a', 'a', 'b']);
    expect(controller.replaceUpcoming).toHaveBeenCalledTimes(1);
    expect(controller.seek).not.toHaveBeenCalled();
  });

  it('throttles queue persistence instead of writing on 4 Hz position updates', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const session = await loadSession();
    session.setMusicOwner('member');
    const stored = vi.spyOn(localStorage, 'setItem');
    await session.playMusicQueue([track('a')]);
    stored.mockClear();
    const controller = mocks.engines[0];
    for (let position = 1; position <= 8; position += 1) {
      now.mockReturnValue(1_000 + position * 250);
      controller.emit({ position, playing: true });
    }
    expect(stored).not.toHaveBeenCalled();
    now.mockReturnValue(12_000);
    controller.emit({ position: 9 });
    expect(stored).toHaveBeenCalledTimes(1);
  });

  it('records completion against the old track at an automatic transition', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    await session.playMusicQueue([track('a'), track('b')]);
    mocks.progress.mockClear();
    const controller = mocks.engines[0];
    controller.emit({ index: 0, position: 100, duration: 100, playing: true });
    controller.emit({ index: 1, position: 0, duration: 100, playing: true });
    await Promise.resolve();

    expect(mocks.progress).toHaveBeenCalledWith('a', expect.objectContaining({ position_seconds: 100, completed: true, playing: false }), { keepalive: true });
  });

  it('reports playback start and pause immediately between periodic checkpoints', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    await session.playMusicQueue([track('a')]);
    const controller = mocks.engines[0];
    controller.emit({ playing: false, loading: true });
    mocks.progress.mockClear();
    controller.emit({ playing: true, loading: false });
    expect(mocks.progress).toHaveBeenLastCalledWith('a', expect.objectContaining({ playing: true }), { keepalive: true });
    controller.emit({ playing: false });
    expect(mocks.progress).toHaveBeenLastCalledWith('a', expect.objectContaining({ playing: false }), { keepalive: true });
  });

  it('pauses immediately when a music response denies access', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 403 })));
    const session = await loadSession();
    session.setMusicOwner('member');
    await session.playMusicQueue([track('a')]);
    const controller = mocks.engines[0];
    const request = controller.options.getAudio?.(controller.queue[0], new AbortController().signal);
    await expect(request).rejects.toThrow('Listening access');

    expect(controller.pause).toHaveBeenCalled();
    expect(session.musicSession().message).toBe('Listening access is currently unavailable.');
  });

  it('streams a queue with a predicted track above the per-track decoded limit before creating an engine', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    await session.playMusicQueue([track('long-opus', { duration: 60 * 60, sample_rate: 48_000, channels: 2 })]);

    expect(mocks.engines).toHaveLength(0);
    expect(mocks.streams).toHaveLength(1);
    expect(mocks.streams[0].play).toHaveBeenCalledWith([expect.objectContaining({ id: 'long-opus' })], 0, 0);
    expect(session.musicSession().mode).toBe('streaming');
  });

  it.each(['duration', 'sample_rate', 'channels'] as const)('streams unprobed audio with missing %s instead of decoding it', async (field) => {
    const session = await loadSession();
    session.setMusicOwner('member');
    await session.playMusicQueue([track('unprobed', { [field]: null })], 0, 60);

    expect(mocks.engines).toHaveLength(0);
    expect(mocks.streams[0].play).toHaveBeenCalledWith([expect.objectContaining({ id: 'unprobed' })], 0, 60);
    expect(session.musicSession().mode).toBe('streaming');
  });

  it('cancels oversized and aborted gapless response streams', async () => {
    const session = await loadSession();
    const oversizedCancel = vi.fn();
    const oversized = new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(9)); },
      cancel: oversizedCancel,
    }));
    await expect(session.readMusicAudio(oversized, new AbortController().signal)).rejects.toThrow(/too large/);
    expect(oversizedCancel).toHaveBeenCalledOnce();

    const abortedCancel = vi.fn();
    const pending = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => undefined), cancel: abortedCancel });
    const controller = new AbortController();
    const reading = session.readMusicAudio(new Response(pending), controller.signal);
    controller.abort();
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
    expect(abortedCancel).toHaveBeenCalledOnce();
  });

  it('selects album, manual, and mixed-queue gain before switching controllers cleanly', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    const queue = [track('a', { duration: 30, sample_rate: 192_000, gain_db: -2, album_gain_db: 6, album_peak: 2 }), track('b', { gain_db: -3, album_gain_db: 6, album_peak: 2 })];
    await session.playMusicQueue(queue);
    const engine = mocks.engines[0];
    expect(engine.setGain).toHaveBeenLastCalledWith(0.5);
    mocks.getQueue.mockResolvedValueOnce([queue[0]]);
    await session.playMusic('member', { item_ids: ['a'] }, undefined, 0, true);
    expect(engine.setGain).toHaveBeenLastCalledWith(10 ** (-2 / 20));
    await session.playMusicQueue([track('a', { gain_db: 6, gain_is_manual: true })]);
    expect(engine.setGain).toHaveBeenLastCalledWith(1);
    await session.playMusicQueue([
      track('a', { album_gain_db: 6, peak: 0.5 }),
      track('b', { album_gain_db: 6, peak: 2 }),
    ]);
    expect(engine.setGain).toHaveBeenLastCalledWith(0.5);
    expect(session.currentMusicSampleRate()).toBe(96_000);

    await session.playMusicQueue([
      track('a', { gain_db: -6, gain_is_manual: true, album_gain_db: 6, album_peak: 2 }),
      track('b', { gain_db: -3, album_gain_db: 6, album_peak: 2 }),
    ]);
    expect(engine.setGain).toHaveBeenLastCalledWith(10 ** (-6 / 20));

    await session.playMusicQueue([
      track('a', { gain_db: -2, album_gain_db: 6, album_peak: 2 }),
      track('b', { album_id: 'album-2', gain_db: -3, album_gain_db: 4, album_peak: 2 }),
    ]);
    expect(engine.setGain).toHaveBeenLastCalledWith(10 ** (-2 / 20));

    await session.streamMusicCurrent();
    expect(engine.dispose).toHaveBeenCalled();
    expect(mocks.streams[0].play).toHaveBeenCalledWith(expect.any(Array), 0, 0);
    expect(session.musicSession().mode).toBe('streaming');
    expect(session.currentMusicSampleRate()).toBeNull();
  });

  it('does not start browser audio when stopping an active speaker fails', async () => {
    mocks.stopCast.mockRejectedValueOnce(new Error('Speaker stop failed'));
    const session = await loadSession();
    session.setMusicOwner('member');
    await session.playMusicQueue([track('a')]);
    expect(mocks.engines).toHaveLength(0);
    expect(session.musicSession().message).toBe('Speaker stop failed');
  });
});

  it('adopts a refreshed canonical queue paused and never resumes the old controller', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    await session.playMusicQueue([track('old')]);
    const old = mocks.engines[0];
    mocks.getShared.mockResolvedValue({ revision: 4, queue: [track('new')], current_index: 0, position_seconds: 0, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
    await session.refreshMusicSharedSession('member');

    expect(old.dispose).toHaveBeenCalled();
    expect(session.musicSession()).toMatchObject({ queue: [track('new')], playback: { playing: false } });
    await session.toggleMusic();
    expect(old.resume).not.toHaveBeenCalled();
    expect(mocks.engines.at(-1)?.play).toHaveBeenCalledWith([expect.objectContaining({ id: 'new' })], 0, 0);
  });

  it('replaces a preloaded successor when canonical wait resolution truncates the queue', async () => {
    const session = await loadSession();
    mocks.putShared.mockReset().mockResolvedValue({ revision: 1, queue: [track('a'), track('b')], current_index: 0, position_seconds: 0, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    await session.playMusicQueue([track('a'), track('b')]);
    const controller = mocks.engines[0];
    await vi.waitFor(() => expect(mocks.putShared).toHaveBeenCalled());
    controller.replaceUpcoming.mockClear();
    mocks.putShared.mockResolvedValue({ revision: 2, queue: [track('a')], current_index: 0, position_seconds: 0, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0,
      entries: [{ kind: 'track', item_id: 'a', state: 'playable', tracks: [track('a')] }, { kind: 'acquisition', request_id: '11111111-1111-4111-8111-111111111111', state: 'awaiting_import', name: 'Album', message: 'Waiting for library import' }], entry_index: 0, unavailable_policy: 'wait' });
    session.setMusicUnavailablePolicy('wait');
    await session.syncMusicSharedSession();
    expect(session.musicSession().queue.map((entry) => entry.id)).toEqual(['a']);
    await vi.waitFor(() => expect(controller.replaceUpcoming).toHaveBeenCalledWith([expect.objectContaining({ id: 'a' })], 'off'));
    expect(session.musicSession().queue.map((entry) => entry.id)).toEqual(['a']);
  });


  it('serializes a durable clear behind an in-flight checkpoint', async () => {
    const session = await loadSession();
    session.setMusicOwner("member");
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    mocks.putShared.mockClear();
    let finish: ((value: object) => void) | undefined;
    mocks.putShared.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await session.playMusicQueue([track('a')]);
    await vi.waitFor(() => expect(mocks.putShared).toHaveBeenCalledTimes(1));
    const closing = session.closeMusic();
    finish?.({ revision: 1, queue: [track('a')], current_index: 0, position_seconds: 0, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
    await closing;
    await vi.waitFor(() => expect(mocks.putShared.mock.calls.some(([body]) => Array.isArray(body.item_ids) && body.item_ids.length === 0 && body.current_index === null)).toBe(true));
    expect(session.musicSession().queue).toEqual([]);
  });


  it('stops the old controller when a sync removes its current track', async () => {
    const session = await loadSession();
    mocks.putShared.mockReset().mockResolvedValue({ revision: 1, queue: [track('a')], current_index: 0, position_seconds: 0, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    await session.playMusicQueue([track('a')]);
    const old = mocks.engines[0];
    await vi.waitFor(() => expect(mocks.putShared).toHaveBeenCalled());
    mocks.putShared.mockResolvedValue({ revision: 2, queue: [track('b')], current_index: 0, position_seconds: 0, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 1 });
    session.setMusicUnavailablePolicy('wait');
    await session.syncMusicSharedSession();
    expect(old.dispose).toHaveBeenCalled();
    expect(session.musicSession()).toMatchObject({ queue: [track('b')], playback: { playing: false } });
  });


  it('maps an engine advance from a direct track into the resolved acquisition entry', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    const snapshot = { revision: 3, queue: [track('direct'), track('album-one'), track('album-two')], current_index: 0, position_seconds: 0,
      repeat: 'off' as const, shuffle: false, active_output: { kind: 'browser' as const }, updated_at: null, removed_count: 0,
      entries: [
        { kind: 'track' as const, item_id: 'direct', state: 'playable' as const, tracks: [track('direct')] },
        { kind: 'acquisition' as const, request_id: '11111111-1111-4111-8111-111111111111', state: 'playable' as const, name: 'Album', tracks: [track('album-one'), track('album-two')] },
      ], entry_index: 0, unavailable_policy: 'skip' as const };
    session.applyMusicSharedSnapshot(snapshot);
    mocks.putShared.mockResolvedValue({ ...snapshot, revision: 4 });
    await session.toggleMusic();
    mocks.engines.at(-1)?.emit({ index: 1, position: 0, playing: true });
    expect(session.musicSession().sharedEntryIndex).toBe(1);
  });

  it('appends generated tracks after Wait without changing the selected duplicate or its position', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    const requestId = '11111111-1111-4111-8111-111111111111';
    const snapshot: MusicSharedSnapshot = { revision: 3, queue_generation: 3, occurrence_ids: ['one', 'two', 'request'], queue: [track('manual'), track('manual')], current_index: 1, position_seconds: 23,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0,
      entries: [{ kind: 'track', item_id: 'manual' }, { kind: 'track', item_id: 'manual' }, { kind: 'acquisition', request_id: requestId, state: 'awaiting_import' }], entry_index: 1, unavailable_policy: 'wait' };
    session.applyMusicSharedSnapshot(snapshot);
    mocks.putShared.mockResolvedValue({ ...snapshot, revision: 4, queue_generation: 4, occurrence_ids: ['one', 'two', 'request', 'new'], entries: [...snapshot.entries!, { kind: 'track', item_id: 'generated', provenance: { source: 'contextual_mix', reason: 'same_artist' } }] });
    await session.appendMusicMix('member', [{ ...track('generated'), reason: { code: 'same_artist', artist_id: 'artist-1' } }]);
    expect(mocks.putShared).toHaveBeenCalledWith(expect.objectContaining({ base_revision: 3, occurrence_ids: ['one', 'two', 'request', null], current_index: 1, position_seconds: 23, entry_index: 1, unavailable_policy: 'wait', entries: [
      { kind: 'track', item_id: 'manual' }, { kind: 'track', item_id: 'manual' }, { kind: 'acquisition', request_id: requestId },
      { kind: 'track', item_id: 'generated', provenance: { source: 'contextual_mix', reason: 'same_artist' } },
    ] }));
    expect(session.musicSession().playback.position).toBe(23);
    expect(session.musicSession().playback.index).toBe(1);
  });

  it('queues the first album paused and rejects edits from a previous member', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    mocks.putShared.mockResolvedValue({ revision: 1, queue: [track('first')], current_index: 0, position_seconds: 0,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0,
      entries: [{ kind: 'track', item_id: 'first' }], entry_index: 0 });
    await expect(session.playAlbumNext('other', ['private'])).rejects.toThrow();
    await session.playAlbumNext('member', ['first']);
    expect(mocks.putShared).toHaveBeenCalledTimes(1);
    expect(mocks.putShared).toHaveBeenCalledWith(expect.objectContaining({ base_revision: 0, entry_index: 0, entries: [{ kind: 'track', item_id: 'first' }] }));
    expect(session.musicSession().playback).toMatchObject({ playing: false, index: 0 });
    expect(session.musicSession().queue.map(item => item.id)).toEqual(['first']);
  });

  it.each(['member switch', 'new revision', 'new playback generation'])('does not acknowledge Play next after a %s during the write', async change => {
    const session = await loadSession();
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    let finish!: (snapshot: MusicSharedSnapshot) => void;
    mocks.putShared.mockReturnValueOnce(new Promise<MusicSharedSnapshot>(resolve => { finish = resolve; }));
    const insertion = session.playAlbumNext('member', ['first']);
    expect(mocks.putShared).toHaveBeenCalledTimes(1);
    const saved: MusicSharedSnapshot = { revision: 1, queue: [track('first')], current_index: 0, position_seconds: 0,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 };
    if (change === 'member switch') session.setMusicOwner('other');
    else session.applyMusicSharedSnapshot({ ...saved, queue: [], current_index: null, revision: change === 'new revision' ? 2 : 0 });
    finish(saved);
    await expect(insertion).rejects.toThrow(/queue changed/);
    expect(session.musicSession().queue).toEqual([]);
  });

  it('queues a whole album after the selected duplicate, ahead of Wait, without starting playback', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    const manual = { kind: 'track' as const, item_id: 'manual' };
    const pending = { kind: 'acquisition' as const, request_id: '11111111-1111-4111-8111-111111111111' };
    const snapshot: MusicSharedSnapshot = { revision: 3, queue: [track('manual'), track('manual')], current_index: 1, position_seconds: 23,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0,
      queue_generation: 3, occurrence_ids: ['first', 'second', 'pending'],
      entries: [manual, { ...manual }, pending], entry_index: 1, unavailable_policy: 'wait' };
    session.applyMusicSharedSnapshot(snapshot);
    const entries = [manual, manual, manual, { kind: 'track', item_id: 'last' }, pending];
    mocks.putShared.mockResolvedValue({ ...snapshot, revision: 4, entries, queue_generation: 4,
      occurrence_ids: ['first', 'second', 'third', 'last', 'pending'], queue: [...snapshot.queue, track('manual'), track('last')] });
    await session.playAlbumNext('member', ['manual', 'last']);
    expect(mocks.putShared).toHaveBeenCalledWith(expect.objectContaining({ base_revision: 3, entry_index: 1, position_seconds: 23,
      occurrence_ids: ['first', 'second', null, null, 'pending'], entries }));
    expect(session.musicSession().playback).toMatchObject({ index: 1, position: 23, playing: false });
    await expect(session.playAlbumNext('member', Array(5000).fill('manual'))).rejects.toThrow(/fit/);
    expect(mocks.putShared).toHaveBeenCalledTimes(1);
  });

  it.each(['gapless', 'streaming'])('keeps Wait ahead of Repeat All and a late Skip save in %s', async mode => {
    const session = await loadSession();
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    const first = track('first', mode === 'streaming' ? { channels: null } : {});
    const snapshot: MusicSharedSnapshot = {
      revision: 3, queue: [first, track('after')], current_index: 0, position_seconds: 0,
      repeat: 'all', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0,
      entries: [{ kind: 'track', item_id: 'first' },
        { kind: 'acquisition', request_id: '11111111-1111-4111-8111-111111111111', state: 'awaiting_import' },
        { kind: 'track', item_id: 'after' }],
      entry_index: 0, unavailable_policy: 'skip',
    };
    session.applyMusicSharedSnapshot(snapshot);
    let finish!: (saved: MusicSharedSnapshot) => void;
    mocks.putShared.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockRejectedValue(new Error('offline'));
    await session.toggleMusic();
    const player = mode === 'streaming' ? mocks.streams[0] : mocks.engines[0];
    session.setMusicUnavailablePolicy('wait');
    expect(player.queue.map(source => source.id)).toEqual(['first']);
    expect(player.setRepeat).toHaveBeenLastCalledWith('off');
    player.replaceUpcoming.mockClear();
    finish({ ...snapshot, revision: 4 });
    await session.syncMusicSharedSession();
    expect(player.replaceUpcoming).not.toHaveBeenCalled();
    expect(mocks.putShared).toHaveBeenLastCalledWith(expect.objectContaining({
      base_revision: 4, unavailable_policy: 'wait', repeat: 'all',
    }));
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    session.setMusicUnavailablePolicy('skip');
    expect(player.queue.map(source => source.id)).toEqual(['first', 'after']);
    expect(player.setRepeat).toHaveBeenLastCalledWith('all');
  });

  it('round-trips generated provenance and Wait when resuming a saved queue', async () => {
    const session = await loadSession();
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    const requestId = '11111111-1111-4111-8111-111111111111';
    const provenance = { source: 'contextual_mix', reason: 'same_artist' } as const;
    const snapshot: MusicSharedSnapshot = {
      revision: 3, queue: [track('manual'), track('manual')], current_index: 1, position_seconds: 23,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0,
      entries: [
        { kind: 'track', item_id: 'manual' }, { kind: 'track', item_id: 'manual' },
        { kind: 'acquisition', request_id: requestId, state: 'awaiting_import' },
        { kind: 'track', item_id: 'generated', provenance },
      ],
      entry_index: 1, unavailable_policy: 'wait',
    };
    session.applyMusicSharedSnapshot({ ...snapshot, unavailable_policy: 'skip', queue: [...snapshot.queue, track('generated')] });
    mocks.putShared.mockResolvedValue({ ...snapshot, revision: 4 });

    await session.toggleMusic();
    session.setMusicUnavailablePolicy('wait');
    expect(mocks.engines[0].queue.map(source => source.id)).toEqual(['manual', 'manual']);
    await session.syncMusicSharedSession();

    expect(mocks.putShared).toHaveBeenCalledWith(expect.objectContaining({
      current_index: 1, position_seconds: 23, entry_index: 1, unavailable_policy: 'wait',
      entries: [
        { kind: 'track', item_id: 'manual' }, { kind: 'track', item_id: 'manual' },
        { kind: 'acquisition', request_id: requestId },
        { kind: 'track', item_id: 'generated', provenance },
      ],
    }));
  });


it('resumes and replays established browser music offline using cached audio with the real cast lifecycle', async () => {
  const cast = await vi.importActual<typeof import('./musicCastSession')>('./musicCastSession');
  mocks.stopCast.mockImplementation(cast.stopMusicCast);
  mocks.forgetCast.mockImplementation(cast.forgetMusicCast);
  mocks.restoreCast.mockImplementation(cast.restoreSharedMusicCast);
  const session = await loadSession();
  session.setMusicOwner('offline-member');
  await session.restoreMusicSharedSession('offline-member');
  const queue = [track('cached')];
  mocks.putShared.mockReset().mockResolvedValue({ revision: 1, queue, current_index: 0, position_seconds: 0, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
  await session.playMusicQueue(queue);
  const engine = mocks.engines[0];
  const cached = new ArrayBuffer(4);
  mocks.offline.mockResolvedValue({ audio: cached });
  mocks.getShared.mockRejectedValue(new TypeError('Offline'));
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  engine.pause.mockImplementationOnce(() => engine.emit({ playing: false }));
  session.pauseMusic();
  await session.toggleMusic();
  expect(engine.resume).toHaveBeenCalledOnce();
  expect(session.musicSession().playback.playing).toBe(true);
  await session.playMusicQueue(queue);
  expect(engine.play).toHaveBeenCalledTimes(2);
  const report = vi.fn();
  expect(await engine.options.getAudio!(engine.queue[0], new AbortController().signal, report)).toBe(cached);
  expect(report).toHaveBeenCalledWith('saved');
  expect(mocks.castControl).not.toHaveBeenCalled();
});
