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
  public readonly replaceUpcoming = vi.fn((queue: MusicSource[]) => { this.queue = queue; });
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
  requestJson: mocks.getShared,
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
vi.mock('./musicEngine', () => ({ MusicEngine: FakeEngine, MAX_AUDIO_BYTES: 8, MAX_DECODED_AUDIO_BYTES: 128 * 1024 * 1024 }));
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
  return import('./musicSession');
}

beforeEach(() => {
  vi.resetModules();
  mocks.getQueue.mockReset();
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
  mocks.getShared.mockResolvedValue({ revision: 0, queue: [], current_index: null, position_seconds: 0, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
  mocks.putShared.mockReset().mockResolvedValue({ revision: 1, queue: [], current_index: null, position_seconds: 0, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
  vi.stubGlobal('AudioContext', FakeAudioContext);
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
});

describe('musicSession', () => {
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
    localStorage.setItem('lumina:music:queue:member', JSON.stringify({ queue: [good], index: 9, position: 42, revision: null }));
    const session = await loadSession();
    session.setMusicOwner('member');
    expect(session.musicSession()).toMatchObject({ queue: [good], playback: { index: 0, position: 42 }, mode: 'gapless' });

    session.setMusicOwner(null);
    localStorage.setItem('lumina:music:queue:member', JSON.stringify({ queue: [{ ...good, audio_url: 'https://example.test/private.flac' }], index: 0, position: Infinity, revision: null }));
    session.setMusicOwner('member');
    expect(session.musicSession().queue).toEqual([]);
  });

  it('discards a pre-shared-session checkpoint without writing its queue to the server', async () => {
    localStorage.setItem('lumina:music:queue:member', JSON.stringify({ queue: [track('old')], index: 0, position: 12 }));
    const session = await loadSession();
    session.setMusicOwner('member');
    expect(session.musicSession().queue).toEqual([]);
    await vi.waitFor(() => expect(session.musicSession().sharedRevision).toBe(0));
    expect(mocks.putShared).not.toHaveBeenCalled();
  });

  it('syncs a current offline checkpoint with a null base to an empty shared session', async () => {
    const local = track('local');
    localStorage.setItem('lumina:music:queue:member', JSON.stringify({ queue: [local], index: 0, position: 12, revision: null, dirty: true }));
    mocks.putShared.mockResolvedValue({ revision: 1, queue: [local], current_index: 0, position_seconds: 12, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
    const session = await loadSession();
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(mocks.putShared).toHaveBeenCalledWith(expect.objectContaining({ base_revision: 0, position_seconds: 12, item_ids: ['local'] })));
    expect(session.musicSession().sharedRevision).toBe(1);
  });

  it('keeps an untouched cached queue provisional when the server has a canonical session', async () => {
    const local = track('local');
    const server = track('server');
    localStorage.setItem('lumina:music:queue:member', JSON.stringify({ queue: [local], index: 0, position: 25, revision: 2, repeat: 'off', shuffle: false, dirty: false }));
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
    expect(localStorage.getItem('lumina:music:queue:member')).not.toContain('server_ticket');
    session.setMusicOwner(null);
    expect(mocks.forgetCast).toHaveBeenCalledWith('member');
  });

  it('preserves a local rewind when its session revision still matches', async () => {
    const local = track('local');
    localStorage.setItem('lumina:music:queue:member', JSON.stringify({ queue: [local], index: 0, position: 12, revision: 3, repeat: 'off', shuffle: false, dirty: true }));
    mocks.getShared.mockResolvedValue({ revision: 3, queue: [local], current_index: 0, position_seconds: 40, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
    mocks.putShared.mockResolvedValue({ revision: 4, queue: [local], current_index: 0, position_seconds: 12, repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
    const session = await loadSession();
    session.setMusicOwner('member');
    await vi.waitFor(() => expect(mocks.putShared).toHaveBeenCalledWith(expect.objectContaining({ base_revision: 3, position_seconds: 12, item_ids: ['local'] })));
    expect(session.musicSession().sharedRevision).toBe(4);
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
    await vi.waitFor(() => expect(controller.replaceUpcoming).toHaveBeenCalledWith([expect.objectContaining({ id: 'a' })]));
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
    const snapshot: MusicSharedSnapshot = { revision: 3, queue: [track('manual'), track('manual')], current_index: 1, position_seconds: 23,
      repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0,
      entries: [{ kind: 'track', item_id: 'manual' }, { kind: 'track', item_id: 'manual' }, { kind: 'acquisition', request_id: requestId, state: 'awaiting_import' }], entry_index: 1, unavailable_policy: 'wait' };
    session.applyMusicSharedSnapshot(snapshot);
    mocks.putShared.mockResolvedValue({ ...snapshot, revision: 4, entries: [...snapshot.entries!, { kind: 'track', item_id: 'generated', provenance: { source: 'contextual_mix', reason: 'same_artist' } }] });
    await session.appendMusicMix('member', [{ ...track('generated'), reason: { code: 'same_artist', artist_id: 'artist-1' } }]);
    expect(mocks.putShared).toHaveBeenCalledWith(expect.objectContaining({ base_revision: 3, current_index: 1, position_seconds: 23, entry_index: 1, unavailable_policy: 'wait', entries: [
      { kind: 'track', item_id: 'manual' }, { kind: 'track', item_id: 'manual' }, { kind: 'acquisition', request_id: requestId },
      { kind: 'track', item_id: 'generated', provenance: { source: 'contextual_mix', reason: 'same_artist' } },
    ] }));
    expect(session.musicSession().playback.position).toBe(23);
    expect(session.musicSession().playback.index).toBe(1);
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
    session.applyMusicSharedSnapshot(snapshot);
    mocks.putShared.mockResolvedValue({ ...snapshot, revision: 4 });

    await session.toggleMusic();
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
