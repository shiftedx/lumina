import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ control: vi.fn(), status: vi.fn(), shared: vi.fn() }));
vi.mock('../../api', async (original) => ({
  ...(await original<typeof import('../../api')>()),
  controlMusicCast: api.control,
  getMusicCastStatus: api.status,
}));
vi.mock('./musicSharedSession', () => ({ getMusicSharedSession: api.shared }));

const session = (owner = 'member-a') => ({
  owner, ticket: 'ticket_123', name: 'Kitchen', playing: true,
  baseIndex: 2, index: 2, position: 12, duration: 180, volume: .4, queued: 3,
});

beforeEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  vi.clearAllMocks();
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  localStorage.clear();
  sessionStorage.clear();
  api.control.mockResolvedValue({});
  api.shared.mockResolvedValue({ active_output: { kind: 'browser' } });
  api.status.mockResolvedValue({ transport_state: 'PLAYING', volume: 45, track: { track_number: 2, position_seconds: 44, duration_seconds: 200 } });
});

describe('memory-only music cast controller', () => {
  it('keeps tickets out of browser storage and reloads only through a validated server descriptor', async () => {
    const first = await import('./musicCastControls');
    first.setMusicCast(session());
    first.updateMusicCastStatus('ticket_123', { transport_state: 'PLAYING' });
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);

    vi.resetModules();
    const reloaded = await import('./musicCastControls');
    await reloaded.restoreMusicCast('member-a');
    expect(reloaded.musicCast()).toBeNull();
    expect(api.status).not.toHaveBeenCalled();

    let resolve: ((value: object) => void) | undefined;
    api.status.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const restoring = reloaded.restoreSharedMusicCast(session());
    expect(reloaded.musicCast()).toBeNull();
    resolve?.({ transport_state: 'PLAYING', volume: 45, track: { track_number: 2, position_seconds: 44, duration_seconds: 200 } });
    await restoring;
    expect(api.status).toHaveBeenCalledWith('ticket_123');
    expect(reloaded.musicCast()).toMatchObject({ owner: 'member-a', playing: true, index: 3, position: 44, duration: 200, volume: .45 });
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('does not install a deferred shared descriptor after its owner is invalidated', async () => {
    const cast = await import('./musicCastControls');
    let resolve: ((value: object) => void) | undefined;
    api.status.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const restoring = cast.restoreSharedMusicCast(session());
    cast.forgetMusicCast('member-a');
    resolve?.({ transport_state: 'PLAYING' });
    await restoring;
    expect(cast.musicCast()).toBeNull();
  });

  it('invalidates pending status before a different member restores without a controller', async () => {
    const cast = await import('./musicCastControls');
    const pending = cast.restoreSharedMusicCast(session());
    await cast.restoreMusicCast('member-b');
    await pending;
    expect(cast.musicCast()).toBeNull();
  });

  it('does not manufacture a controller on a transient restore failure and supports retry', async () => {
    const cast = await import('./musicCastControls');
    api.status.mockRejectedValueOnce(Object.assign(new Error('Gateway'), { status: 502 }));
    await cast.restoreSharedMusicCast(session());
    expect(cast.musicCast()).toBeNull();
    await cast.restoreSharedMusicCast(session());
    expect(cast.musicCast()).toMatchObject({ playing: true, index: 3 });
    expect(cast.sonosEvidence()?.systemRoute.value).toBe('sonos');
    expect(cast.sonosEvidence()?.receiver.state).toBe('unknown');
    api.status.mockRejectedValueOnce(new Error('Offline'));
    await cast.restoreMusicCast('member-a');
    expect(cast.sonosEvidence()).toBeNull();
    expect(cast.musicCast()).toMatchObject({ playing: false, index: 3, position: 44 });
    expect(cast.handleMusicCastStatusError('ticket_123', { status: 502 })).toBe(false);
  });

  it.each([401, 403, 404])('clears a rejected in-memory ticket after HTTP %s', async (status) => {
    const cast = await import('./musicCastControls');
    cast.setMusicCast(session());
    api.status.mockRejectedValueOnce(Object.assign(new Error('Rejected'), { status }));
    await cast.restoreMusicCast('member-a');
    expect(cast.musicCast()).toBeNull();
  });

  it('rejects URL-shaped server tickets without a status request', async () => {
    const cast = await import('./musicCastControls');
    await cast.restoreSharedMusicCast({ ...session(), ticket: 'https://example.com/ticket' });
    expect(cast.musicCast()).toBeNull();
    expect(api.status).not.toHaveBeenCalled();
  });

  it('clears memory after Stop even when the speaker request fails', async () => {
    const cast = await import('./musicCastControls');
    cast.setMusicCast(session());
    api.control.mockRejectedValueOnce(new Error('Speaker unreachable'));
    await expect(cast.stopMusicCast()).rejects.toThrow('Speaker unreachable');
    expect(cast.musicCast()).toBeNull();
  });

  it('stops a cold-reload controller through authenticated server state', async () => {
    api.shared.mockResolvedValueOnce({ active_output: { kind: 'sonos', ticket_id: 'server_ticket' } });
    const cast = await import('./musicCastControls');
    await cast.stopMusicCast('member-a');
    expect(api.shared).toHaveBeenCalledOnce();
    expect(api.control).toHaveBeenCalledWith('server_ticket', 'stop');
    expect(cast.musicCast()).toBeNull();
  });

  it('does not send a speaker stop for authenticated browser output after cold reload', async () => {
    api.shared.mockResolvedValueOnce({ active_output: { kind: 'browser' } });
    const cast = await import('./musicCastControls');
    await cast.stopMusicCast('member-a');
    expect(api.shared).toHaveBeenCalledOnce();
    expect(api.control).not.toHaveBeenCalled();
  });

  it('stops only the requested owner and forgets an account-switch controller', async () => {
    const cast = await import('./musicCastControls');
    cast.setMusicCast(session('member-b'));
    await cast.stopMusicCast('member-a');
    expect(api.control).not.toHaveBeenCalled();
    expect(api.shared).not.toHaveBeenCalled();
    expect(cast.musicCast()?.owner).toBe('member-b');
    cast.forgetMusicCast('member-b');
    expect(cast.musicCast()).toBeNull();
  });

  it('still stops a cold-reload speaker when shared status restoration runs concurrently', async () => {
    const cast = await import('./musicCastControls');
    let resolveShared: ((value: object) => void) | undefined;
    let resolveStatus: ((value: object) => void) | undefined;
    api.shared.mockImplementationOnce(() => new Promise((done) => { resolveShared = done; }));
    api.status.mockImplementationOnce(() => new Promise((done) => { resolveStatus = done; }));
    const stopping = cast.stopMusicCast('member-a');
    const restoring = cast.restoreSharedMusicCast(session());
    resolveShared?.({ active_output: { kind: 'sonos', ticket_id: 'ticket_123' } });
    await stopping;
    expect(api.control).toHaveBeenCalledWith('ticket_123', 'stop');
    resolveStatus?.({ transport_state: 'PLAYING' });
    await restoring;
    expect(cast.musicCast()).toBeNull();
  });

  it('does not resurrect a cold-reload stop after an owner transition', async () => {
    const cast = await import('./musicCastControls');
    let resolve: ((value: object) => void) | undefined;
    api.shared.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const stopping = cast.stopMusicCast('member-a');
    cast.forgetMusicCast('member-a');
    resolve?.({ active_output: { kind: 'sonos', ticket_id: 'server_ticket' } });
    await stopping;
    expect(api.control).not.toHaveBeenCalled();
  });

  it('supports playback, validated restore and stop when browser storage is denied', async () => {
    const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Denied'); });
    const cast = await import('./musicCastControls');
    cast.setMusicCast(session());
    await cast.restoreSharedMusicCast(session());
    expect(cast.musicCast()?.playing).toBe(true);
    await cast.stopMusicCast('member-a');
    expect(api.control).toHaveBeenCalledWith('ticket_123', 'stop');
    expect(cast.musicCast()).toBeNull();
    expect(writes).not.toHaveBeenCalled();
  });
});


it.each(['forget', 'clear', 'invalid restore', 'rejected restore', 'other owner'])('requires authenticated output lookup after %s invalidates known browser output', async (transition) => {
  const cast = await import('./musicCastControls');
  await cast.stopMusicCast('member-a');
  if (transition === 'forget') cast.forgetMusicCast('member-a');
  if (transition === 'clear') cast.setMusicCast(null);
  if (transition === 'invalid restore') await cast.restoreSharedMusicCast({ ...session(), ticket: 'https://example.com/ticket' });
  if (transition === 'rejected restore') {
    api.status.mockRejectedValueOnce({ status: 401 });
    await cast.restoreSharedMusicCast(session());
  }
  if (transition === 'other owner') await cast.restoreMusicCast('member-b');
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  api.shared.mockRejectedValueOnce(new TypeError('Offline'));
  await expect(cast.stopMusicCast('member-a')).rejects.toThrow('Offline');
  expect(api.control).not.toHaveBeenCalled();
});

it('fails closed on an unknown offline cold reload and observes canonical Sonos transitions while online', async () => {
  const cast = await import('./musicCastControls');
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  api.shared.mockRejectedValueOnce(new TypeError('Offline'));
  await expect(cast.stopMusicCast('member-a')).rejects.toThrow('Offline');
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  await cast.stopMusicCast('member-a');
  api.shared.mockResolvedValueOnce({ active_output: { kind: 'sonos', ticket_id: 'canonical_ticket' } });
  await cast.stopMusicCast('member-a');
  expect(api.control).toHaveBeenCalledWith('canonical_ticket', 'stop');
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  api.shared.mockRejectedValueOnce(new TypeError('Offline'));
  await expect(cast.stopMusicCast('member-a')).rejects.toThrow('Offline');
});

it('does not let an older browser lookup override a concurrent Sonos restore or a newly set cast', async () => {
  const cast = await import('./musicCastControls');
  let resolve: ((value: object) => void) | undefined;
  api.shared.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  const stopping = cast.stopMusicCast('member-a');
  api.status.mockRejectedValueOnce({ status: 401 });
  await cast.restoreSharedMusicCast(session());
  resolve?.({ active_output: { kind: 'browser' } });
  await stopping;
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  api.shared.mockRejectedValueOnce(new TypeError('Offline'));
  await expect(cast.stopMusicCast('member-a')).rejects.toThrow('Offline');
  cast.setMusicCast(session());
  api.control.mockRejectedValueOnce(new Error('Speaker unreachable'));
  await expect(cast.stopMusicCast('member-a')).rejects.toThrow('Speaker unreachable');
});

it('requires a paused receiver at the exact filtered occurrence before returning', async () => {
  const cast = await import('./musicCastControls');
  cast.setMusicCast({ ...session(), queueIndices: [2, 5, 7] });
  const paused = { transport_state: 'PAUSED_PLAYBACK', track: { track_number: 2, position_seconds: 42.125 } };
  for (const status of [ { ...paused, transport_state: 'PLAYING' }, { ...paused, track: { track_number: 1 } },
    { ...paused, track: { track_number: 4, position_seconds: 99 } } ]) {
    api.status.mockResolvedValueOnce(status);
    await expect(cast.pauseMusicCastForReturn('member-a', 2)).rejects.toThrow();
    expect(cast.musicCast()).toMatchObject({ index: 2, position: 12 });
  }
  api.status.mockResolvedValue(paused);
  await expect(cast.pauseMusicCastForReturn('member-a', 2)).rejects.toThrow('changed tracks');
  await expect(cast.pauseMusicCastForReturn('member-a', 5)).resolves.toMatchObject({ index: 5, position: 42.125, playing: false });
  expect(api.control.mock.calls.every(([, action]) => action === 'pause')).toBe(true);
});

it('ignores late acknowledgements after owner loss and preserves the last confirmed occurrence on invalid status', async () => {
  const cast = await import('./musicCastControls');
  cast.setMusicCast(session());
  cast.updateMusicCastStatus('ticket_123', { transport_state: 'PLAYING', track: { track_number: 99, position_seconds: 99 } });
  expect(cast.musicCast()).toMatchObject({ playing: false, index: 2, position: 12 });
  const returning = cast.pauseMusicCastForReturn('member-a', 2);
  cast.forgetMusicCast('member-a');
  await expect(returning).rejects.toThrow('changed');
  expect(api.status).not.toHaveBeenCalled();
  expect(cast.musicCast()).toBeNull();
});

it('cancels browser startup on manual pause while waiting for the receiver', async () => {
  const cast = await import('./musicCastControls');
  const music = await import('./musicPlayerSession');
  music.setMusicOwner('member-a');
  const queue = Array.from({ length: 5 }, (_, i) => ({ id: String(i) } as import('./musicTypes').MusicTrack));
  music.applyMusicSharedSnapshot({ revision: 3, queue, current_index: 2, position_seconds: 12,
    repeat: 'off', shuffle: false, active_output: { kind: 'browser' }, updated_at: null, removed_count: 0 });
  cast.setMusicCast(session());
  api.status.mockResolvedValueOnce({ transport_state: 'PAUSED_PLAYBACK', track: { track_number: 1, position_seconds: 13 } });
  const returning = music.resumeMusicFromCast(queue, 2, 12);
  music.pauseMusic();
  await expect(returning).rejects.toThrow('output changed');
  expect(music.musicSession().playback.playing).toBe(false);
  expect(cast.musicCast()).toMatchObject({ playing: false, position: 13 });
  expect(api.control.mock.calls).toEqual([['ticket_123', 'pause']]);
});

it('keeps a lost speaker paused at the confirmed duplicate occurrence until explicit recovery', async () => {
  const cast = await import('./musicCastControls');
  const music = await import('./musicPlayerSession');
  music.setMusicOwner('member-a');
  const queue = ['a', 'b', 'a'].map((id) => ({ id } as import('./musicTypes').MusicTrack));
  music.applyMusicSharedSnapshot({ revision: 4, queue, current_index: 0, position_seconds: 1,
    repeat: 'off', shuffle: false, active_output: { kind: 'sonos', ticket_id: 'ticket_123',
      speaker_id: 'speaker', queue_indices: [0, 2] }, updated_at: null, removed_count: 0 });
  cast.setMusicCast({ ...session(), baseIndex: 0, index: 0, queueIndices: [0, 2], queued: 2 });
  cast.updateMusicCastStatus('ticket_123', { transport_state: 'PLAYING', track: { track_number: 2, position_seconds: 31.25 } });
  cast.setMusicCast({ ...cast.musicCast()!, position: 99 }); // Optimistic seek, no status yet.
  expect(cast.handleMusicCastStatusError('ticket_123', { status: 404 })).toBe(true);
  await Promise.resolve();
  expect(cast.musicCast()).toBeNull();
  expect(music.musicSession().playback).toMatchObject({ playing: false, index: 2, position: 31.25 });
  expect(music.musicSession().message).toContain('choose Play');
  expect(api.control).not.toHaveBeenCalled();
});

it('rejects reordered or repeated queue occurrences before publishing restored controls', async () => {
  const cast = await import('./musicCastControls');
  const music = await import('./musicPlayerSession');
  const previous = music.musicSession();
  const queue = Array.from({ length: 8 }, (_, i) => ({ id: String(i) } as import('./musicTypes').MusicTrack));
  for (const queueIndices of [[2, 7, 5], [2, 5, 5]]) {
    expect(() => music.applyMusicSharedSnapshot({ revision: 5, queue, current_index: 2, position_seconds: 12,
      repeat: 'off', shuffle: false, active_output: { kind: 'sonos', ticket_id: 'ticket_123',
        speaker_id: 'speaker', queue_indices: queueIndices }, updated_at: null, removed_count: 0 })).toThrow('queue order');
    expect(music.musicSession()).toBe(previous);
    await cast.restoreSharedMusicCast({ ...session(), queueIndices });
    expect(cast.musicCast()).toBeNull();
  }
  expect(api.status).not.toHaveBeenCalled();
});

it('keeps the latest filtered occurrence when earlier volume and seek controls finish', async () => {
  const cast = await import('./musicCastControls');
  const source = { ...session(), queueIndices: [2, 5, 7] };
  cast.setMusicCast(source);
  const volume = cast.sendMusicCastControl(source, 'volume', .7);
  const seek = cast.sendMusicCastControl(source, 'seek', 88);
  cast.updateMusicCastStatus(source.ticket, { transport_state: 'PLAYING', track: { track_number: 2, position_seconds: 3 } });
  await Promise.all([volume, seek]);
  expect(cast.musicCast()).toMatchObject({ index: 5, position: 3, volume: .7, playing: true });
});
