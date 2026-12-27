// @vitest-environment jsdom

import { expect, it, vi } from 'vitest';

import { readMusicCheckpoint } from './musicCheckpoint';
import type { MusicSharedSnapshot, MusicSharedWrite } from './musicSharedSession';
import type { MusicTrack } from './musicTypes';

const mode = import.meta.env.VITE_LUMINA_QUEUE_BENCH;
const smoke = mode === 'smoke';
const route = '/api/me/music-session';

// Scale musicSession.test.ts's paused [a, b, a] duplicate fixture.
function fixture(size: number): MusicSharedSnapshot {
  const queue = Array.from({ length: size }, (_, index): MusicTrack => {
    const id = index === size - 1 || index === 0 ? 'a' : `b${index}`;
    return {
      id, title: id, artist: 'Artist', album_artist: 'Artist', album: 'Album',
      album_id: 'album-1', artist_id: 'artist-1', number: 1, disc: 1, duration: 100,
      artwork_url: null, audio_url: `/api/music/tracks/${id}/audio`, codec: 'flac',
      sample_rate: 96_000, bit_depth: 24, channels: 2, gain_db: null, genres: [], edited: false,
    };
  });
  return {
    queue, revision: 5, current_index: 0, position_seconds: 48, repeat: 'off', shuffle: false,
    active_output: { kind: 'browser' }, updated_at: null, removed_count: 0,
  };
}

it.runIf(smoke || mode === '1').each([
  { size: smoke ? 3 : 1000, shared: true },
  { size: smoke ? 4 : 10000, shared: false },
])('paused duplicate reorder and Undo, size $size, shared $shared', async ({ size, shared }) => {
  const player = await import("./musicPlayerSession");
  const owner = `queue-benchmark-${size}`;
  const initial = fixture(size);
  const ids = initial.queue.map((_, i) => `occ-${i}`);
  const movedIds = [ids[0], ids[size - 1], ...ids.slice(1, -1)];
  const moved = [initial.queue[0], initial.queue[size - 1], ...initial.queue.slice(1, -1)];
  const originalOrder = initial.queue.map(track => track.id);
  const movedOrder = moved.map(track => track.id);
  const requests: Array<{ path: string; method: string; body: MusicSharedWrite }> = [];
  let revision = initial.revision;
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const path = new URL(String(input), location.origin).pathname;
    const method = init?.method ?? 'GET';
    // Keep mock parsing and response construction outside synchronous dispatch timing.
    await Promise.resolve();
    if (path === route && method === 'GET') {
      return Response.json(shared
        ? { ...initial, occurrence_ids: ids, queue_generation: revision, undo_summary: null }
        : { ...initial, queue: [], current_index: null, position_seconds: 0 });
    }
    const body = JSON.parse(String(init?.body));
    requests.push({ path, method, body });
    if (method === 'PUT' && path === route) {
      // Smoke injects the same rejection on a tiny payload.
      if (body.item_ids.length > 5000 || (smoke && !shared)) {
        return Response.json({ detail: 'Queue exceeds limit' }, { status: 422 });
      }
      return Response.json({ ...initial, revision: revision + requests.length, queue: moved,
        occurrence_ids: movedIds, queue_generation: revision + 1, undo_summary: 'Reordered queue' });
    }
    if (shared && method === 'POST' && path === route + '/undo') {
      return Response.json({ ...initial, revision: revision + 3, occurrence_ids: ids,
        queue_generation: revision + 3, undo_summary: null });
    }
    throw new Error('Unexpected benchmark request');
  });

  const samples = { reorderDispatchMs: [] as number[], undoDispatchMs: [] as number[] };
  try {
    player.setMusicOwner(owner);
    await vi.waitFor(() => expect(player.musicSession().sharedRevision).toBe(revision));
    // A 10k queue cannot be restored or acknowledged. Exercise only provisional memory state.
    if (!shared) player.applyMusicSharedSnapshot(initial);
    for (let i = 0; i < (smoke ? 2 : 30); i++) {
      requests.length = 0;
      const start = performance.now();
      player.reorderMusic(size - 1, 1);
      samples.reorderDispatchMs.push(performance.now() - start);
      expect(player.musicSession().queue.map(track => track.id)).toEqual(movedOrder);
      await player.sharedWrite;
      expect(player.musicSession().sharedRevision).toBe(revision + Number(shared));
      if (!shared) expect(player.musicSession().message).toContain('sync is unavailable');

      const undo = performance.now();
      player.undoMusicMove();
      samples.undoDispatchMs.push(performance.now() - undo);
      if (shared) {
        expect(player.musicSession().undoing).toBe(true);
        await vi.waitFor(() => expect(player.musicSession().undoing).toBe(false), { interval: 1 });
      } else {
        expect(player.musicSession().queue.map(track => track.id)).toEqual(originalOrder);
        await player.sharedWrite;
        expect(player.musicSession().message).toContain('sync is unavailable');
        if (!smoke) expect(readMusicCheckpoint(owner)).toBeNull();
      }
      expect(requests.map(r => [r.method, r.path])).toEqual([
        ['PUT', route], ['PUT', route], ...(shared ? [['POST', route + '/undo']] : []),
      ]);
      for (const [index, { body }] of requests.slice(0, 2).entries()) {
        const order = shared || index === 0 ? movedOrder : originalOrder;
        expect(body.item_ids).toEqual(order);
        expect(body.entries?.map(entry => entry.kind === 'track' && entry.item_id)).toEqual(order);
        expect(body.occurrence_ids).toEqual(shared ? movedIds : undefined);
        expect(body).toMatchObject({ base_revision: revision + (shared ? index : 0), current_index: 0, position_seconds: 48 });
      }
      if (shared) {
        expect(requests[2].body).toEqual({ base_revision: revision + 2, queue_generation: revision + 1 });
        revision += 3;
        expect(player.musicSession().history).toEqual({ generation: revision, summary: null, remote: false });
      }
      const state = player.musicSession();
      expect(state.sharedRevision).toBe(revision);
      expect(state.queue.map(track => track.id)).toEqual(originalOrder);
      expect(state.playback).toMatchObject({ index: 0, position: 48, playing: false });
      expect(player.sharedDirty).toBe(!shared);
    }
  } finally {
    player.setMusicOwner(null);
    fetchMock.mockRestore();
    localStorage.removeItem(`lumina:music:queue:${owner}`);
    if (!smoke) {
      for (const [metric, rawMs] of Object.entries(samples)) {
        const sorted = [...rawMs].sort((a, b) => a - b);
        const rank = (p: number) => sorted[Math.ceil(sorted.length * p) - 1];
        console.info(JSON.stringify({ fixture: 'paused-duplicate-v1', size, metric,
          undo: shared ? 'pending only' : 'local inverse, PUT rejected',
          rawMs, count: rawMs.length, p50: rank(.5), p95: rank(.95), worst: rank(1) }));
      }
    }
  }
}, 60_000);
