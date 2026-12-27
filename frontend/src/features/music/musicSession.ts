import { useSyncExternalStore } from 'react';

import { ApiRequestError, getContextualMusicMix, getMusicQueue, updatePlaybackProgress } from '../../api';
import { shuffled } from '../gallery/albumQueue';
import { forgetMusicCast, musicCast, pauseMusicCastForReturn, restoreSharedMusicCast, sonosEvidence, stopMusicCast } from './musicCastSession';
import { MAX_AUDIO_BYTES, MAX_DECODED_AUDIO_BYTES, MusicEngine, type MusicEngineState, type MusicRepeatMode, type MusicSource } from './musicEngine';
import { bindOfflineMusicOwner } from './musicOfflineStore';
import { offlineTrack } from './musicOffline';
import { readMusicCheckpoint, storeMusicCheckpoint } from './musicCheckpoint';
import { recordMusicListening, setListeningExportOwner } from './musicListeningExport';
import { getMusicSharedSession, putMusicSharedSession, undoMusicSharedSession, type MusicQueueEntry, type MusicSharedSnapshot } from './musicSharedSession';
import { MusicStream } from './musicStream';
import type { MusicTrack } from './musicTypes';
import type { MusicMixPreview } from '../../api';

export interface MusicSession {
  owner: string | null;
  queue: MusicTrack[];
  playback: MusicEngineState;
  mode: 'gapless' | 'streaming';
  volume: number;
  normalize: boolean;
  repeat: MusicRepeatMode;
  shuffle: boolean;
  sharedRevision: number | null;
  updatingRecommendations?: boolean;
  history?: { generation: number; summary?: string | null; remote: boolean };
  undoing?: boolean;
  lastMove?: { from: number; to: number; summary: string } | null;
  sharedConflict: MusicSharedSnapshot | null;
  crossfadeSeconds: number;
  sleepUntil: number | null;
  message: string | null;
  sharedEntries: MusicQueueEntry[];
  sharedEntryIndex: number | null;
  unavailablePolicy: 'skip' | 'wait';
  continuation: boolean;
}

interface PlaybackController {
  pause(): void;
  resume(): Promise<void>;
  seek(position: number): Promise<void>;
  next(): Promise<void>;
  previous(): Promise<void>;
  setVolume(volume: number): void;
  setGain(gain: number): void;
  setRepeat(mode: MusicRepeatMode): void;
  setCrossfade?(seconds: number): void;
  replaceUpcoming(queue: readonly MusicSource[]): void;
  getState(): MusicEngineState;
  dispose(): void;
}

const EMPTY_PLAYBACK: MusicEngineState = { index: -1, position: 0, duration: 0, playing: false, loading: false, error: null };
let state: MusicSession = { owner: null, queue: [], playback: EMPTY_PLAYBACK, mode: 'gapless', volume: 0.8, normalize: true, repeat: 'off', shuffle: false, sharedRevision: null, sharedConflict: null, crossfadeSeconds: 0, sleepUntil: null, message: null, sharedEntries: [], sharedEntryIndex: null, unavailablePolicy: 'skip', continuation: false };
let generation = 0;
let continuationIntent = 0;
let continuationArmed = false;
let continuationRequest: AbortController | null = null;
let recentRecommendations: string[] = [];
try { state.continuation = localStorage.getItem('lumina:music:continuation') === 'true'; } catch { /* device preference */ }
export function cancelMusicContinuation(): void {
  continuationIntent += 1;
  continuationArmed = false;
  continuationRequest?.abort();
  continuationRequest = null;
}
export function setMusicContinuation(enabled: boolean): void {
  if (!enabled) cancelMusicContinuation();
  else if (state.playback.playing && !musicCast()) continuationArmed = true;
  emit({ continuation: enabled });
  try { localStorage.setItem('lumina:music:continuation', String(enabled)); } catch { /* device preference */ }
}

let engine: MusicEngine | null = null;
let stream: MusicStream | null = null;
let context: AudioContext | null = null;
let checkpointAt = 0;
let accessStopped = false;
let lastCompleted: string | null = null;
let sharedDirty = false;
// Entry objects survive moves, including moves made while an insertion is saving.
const occurrences = new WeakMap<MusicQueueEntry, string>();
function queueHistory(snapshot: MusicSharedSnapshot, entries = snapshot.entries ?? state.sharedEntries): MusicSession['history'] {
  const ids = snapshot.occurrence_ids;
  if (!ids || snapshot.queue_generation == null || ids.length !== entries.length) return undefined;
  entries.forEach((entry, index) => occurrences.set(entry, ids[index]));
  return { generation: snapshot.queue_generation, summary: snapshot.undo_summary, remote: snapshot.active_output.kind !== 'browser' };
}

let localChange = 0;
let sharedWrite: Promise<void> | null = null;
let sharedQueued = false;
let outputTransfer: number | null = null;
let adoptingShared = false;
let sleepTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
const listeners = new Set<() => void>();
const emit = (patch: Partial<MusicSession>) => {
  if (state.history && !('history' in patch) && ((patch.sharedEntries && patch.sharedEntries !== state.sharedEntries)
    || patch.unavailablePolicy)) patch.history = { ...state.history, summary: null };
  const move = state.lastMove;
  if (move && (patch.sharedConflict || (patch.queue && !patch.lastMove)
    || (patch.playback && patch.playback.index >= Math.min(move.from, move.to)))) {
    patch.lastMove = null;
  }
  state = { ...state, ...patch };
  listeners.forEach((listener) => listener());
};
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export function useMusicSession(): MusicSession {
  const session = useSyncExternalStore(subscribe, () => state);
  const reason = session.playback.boundaryReason;
  if (session.message || musicCast()) return session;
  const track = session.queue[session.playback.index];
  const manual = track?.gain_is_manual && track.gain_db != null
    ? `Manual gain ${track.gain_db} dB${session.normalize ? ' (peak limited)' : ' (normalization off)'}.` : '';
  if (!reason || reason === 'queue end') return manual ? { ...session, message: manual } : session;
  const message = {
    streaming: 'Browser streaming controls transitions. Crossfade is unavailable.',
    crossfade: 'Crossfade overlaps adjacent tracks.',
    'preload failed': 'The next track could not preload. Playback may pause between tracks.',
    'waiting for import': 'Waiting for a requested album to import.',
  }[reason];
  return { ...session, message: manual ? `${message} ${manual}` : message };
}
// Album tables only need to render when the current track changes.
export const useCurrentMusicTrack = (owner?: string) => useSyncExternalStore(subscribe,
  () => owner && owner === state.owner ? state.queue[state.playback.index]?.id : undefined);
export const musicSession = (): MusicSession => state;
if (typeof window !== 'undefined') window.addEventListener('online', () => { if (state.owner) void restoreMusicSharedSession(state.owner); });

const sourceFor = (track: MusicTrack): MusicSource => ({
  id: track.id,
  url: track.audio_url,
  fallbackUrl: `${track.audio_url}?format=wav`,
  duration: track.duration ?? undefined,
  codec: track.codec ?? undefined,
  bitDepth: track.bit_depth ?? undefined,
  sampleRate: track.sample_rate ?? undefined,
  channels: track.channels ?? undefined,
});
const predictedDecodedBytes = (track: MusicTrack): number | null => {
  const facts = [track.duration, track.sample_rate, track.channels];
  if (!facts.every((value) => typeof value === 'number' && Number.isFinite(value) && value > 0)) return null;
  const bytes = track.duration! * track.sample_rate! * track.channels! * Float32Array.BYTES_PER_ELEMENT;
  return Number.isFinite(bytes) && bytes > 0 ? bytes : null;
};
const queueNeedsStreaming = (queue: readonly MusicTrack[]): boolean => queue.some((track) => {
  const bytes = predictedDecodedBytes(track);
  return bytes === null || bytes > MAX_DECODED_AUDIO_BYTES;
});
const activeController = (): PlaybackController | null => state.mode === 'streaming' ? stream : engine;

export function musicPlaybackEvidence() {
  if (!state.owner || outputTransfer !== null) return null;
  const remote = musicCast();
  if (remote) return remote.owner === state.owner ? sonosEvidence() : null;
  return (state.mode === 'streaming' ? stream : engine)?.getEvidence() ?? null;
}

function persist(localOutput = !musicCast() && outputTransfer === null): void {
  if (!state.owner) return;
  storeMusicCheckpoint(state.owner, {
    queue: state.queue, index: state.playback.index, position: state.playback.position,
    revision: state.sharedRevision, repeat: state.repeat, shuffle: state.shuffle, dirty: sharedDirty,
    entries: state.sharedEntries, entryIndex: state.sharedEntryIndex, unavailablePolicy: state.unavailablePolicy,
    localOutput,
  });
}

export function setMusicOwner(owner: string | null): void {
  if (state.owner === owner) return;
  cancelMusicContinuation();
  recentRecommendations = [];
  const previousOwner = state.owner;
  generation += 1;
  if (previousOwner) forgetMusicCast(previousOwner);
  setListeningExportOwner(owner);
  engine?.dispose();
  stream?.dispose();
  engine = null;
  stream = null;
  context = null;
  accessStopped = false;
  checkpointAt = 0;
  lastCompleted = null;
  sharedDirty = false;
  sharedWrite = null;
  sharedQueued = false;
  if (sleepTimer !== null) { globalThis.clearTimeout(sleepTimer); sleepTimer = null; }
  if (!owner && previousOwner) {
    try { localStorage.removeItem(`lumina:music:sleep:${previousOwner}`); } catch { /* local preference only */ }
  }
  bindOfflineMusicOwner(owner, () => setMusicOwner(null));
  outputTransfer = null;
  state = { ...state, owner, history: undefined, undoing: false, updatingRecommendations: false, lastMove: null, repeat: 'off', queue: [], playback: EMPTY_PLAYBACK, mode: 'gapless', shuffle: false, sharedRevision: null, sharedConflict: null, sleepUntil: null, message: null, sharedEntries: [], sharedEntryIndex: null, unavailablePolicy: 'skip', continuation: false };
  if (owner) {
    const stored = readMusicCheckpoint(owner);
    if (stored) {
      state = {
        ...state, queue: stored.queue, repeat: stored.repeat === 'all' || stored.repeat === 'one' ? stored.repeat : 'off',
        shuffle: stored.shuffle === true, sharedRevision: stored.revision,
        sharedEntries: stored.entries ?? [], sharedEntryIndex: stored.entryIndex ?? null,
        unavailablePolicy: stored.unavailablePolicy === 'wait' ? 'wait' : 'skip',
        playback: { ...EMPTY_PLAYBACK, index: stored.index, position: stored.position },
      };
      sharedDirty = stored.dirty === true;
    }
    try {
      const until = Number(localStorage.getItem(`lumina:music:sleep:${owner}`));
      if (Number.isFinite(until) && until > Date.now()) setMusicSleepTimer((until - Date.now()) / 60_000);
    } catch { /* local timer is optional */ }
  }
  emit({});
  if (owner) void restoreMusicSharedSession(owner);
}

function sharedPayload(base_revision: number) {
  return { base_revision,
    occurrence_ids: state.history ? state.sharedEntries.map(entry => occurrences.get(entry) ?? null) : undefined,
    item_ids: state.queue.map((track) => track.id), current_index: state.queue.length ? Math.max(0, Math.min(state.playback.index, state.queue.length - 1)) : null, position_seconds: Math.max(0, state.playback.position), repeat: state.repeat, shuffle: state.shuffle, active_output: { kind: 'browser' as const },
    entries: state.sharedEntries.length ? state.sharedEntries.map((entry) => entry.kind === 'track'
      ? { kind: 'track' as const, item_id: entry.item_id, ...(entry.provenance && { provenance: entry.provenance }) }
      : { kind: 'acquisition' as const, request_id: entry.request_id }) : undefined,
    entry_index: state.sharedEntryIndex, unavailable_policy: state.unavailablePolicy };
}

export function applyMusicSharedSnapshot(snapshot: MusicSharedSnapshot): void {
  if (snapshot.active_output.kind === 'sonos') {
    const indices = snapshot.active_output.queue_indices;
    if (!Array.isArray(indices) || !indices.length || indices.length > 100 ||
        indices.some((index, i) => !Number.isInteger(index) || !snapshot.queue[index] || (i > 0 && index <= indices[i - 1]))) {
      throw new Error('The speaker did not confirm the queue order. Refresh the shared queue.');
    }
  }
  // Canonical restore is deliberately paused. Dispose first so a later toggle
  // cannot resume a stale decoded queue after a conflict or an import refresh.
  cancelMusicContinuation();
  adoptingShared = true;
  generation += 1;
  try {
    engine?.dispose();
    stream?.dispose();
    engine = null;
    stream = null;
    context = null;
    const entries = snapshot.entries ?? trackRefs(snapshot.queue);
    emit({ history: queueHistory(snapshot, entries), queue: snapshot.queue, repeat: snapshot.repeat, shuffle: snapshot.shuffle,
      sharedRevision: snapshot.revision, sharedConflict: null, sharedEntries: entries, sharedEntryIndex: snapshot.entry_index ?? snapshot.current_index, unavailablePolicy: snapshot.unavailable_policy ?? 'skip', playback: { ...EMPTY_PLAYBACK, index: snapshot.current_index ?? -1, position: snapshot.position_seconds } });
  } finally { adoptingShared = false; }
  if (state.owner && snapshot.active_output.kind === 'sonos') {
    const indices = snapshot.active_output.queue_indices;
    const index = indices[0] ?? snapshot.current_index ?? 0;
    const owner = state.owner;
    void restoreSharedMusicCast({ owner: state.owner, ticket: snapshot.active_output.ticket_id, name: 'Sonos speaker', playing: false, queueIndices: indices,
      baseIndex: index, index, position: snapshot.position_seconds, duration: snapshot.queue[index]?.duration ?? 0,
      volume: null, queued: Math.max(1, indices.length),
      onAccessLost: (lastIndex, position) => {
        if (state.owner !== owner || state.queue !== snapshot.queue || !indices.includes(lastIndex)) return;
        cancelMusicContinuation();
        generation += 1;
        activeController()?.pause();
        emit({ playback: { ...EMPTY_PLAYBACK, index: lastIndex, position, duration: state.queue[lastIndex].duration ?? 0 },
          sharedEntryIndex: entryForFlatIndex(state.sharedEntries, lastIndex),
          message: 'Speaker access ended. Check that the speaker stopped, then choose Play to resume here.' });
      } });
  }
  sharedDirty = false;
  persist(snapshot.active_output.kind === 'browser');
}

function conflictSnapshot(error: unknown): MusicSharedSnapshot | null {
  if (!(error instanceof ApiRequestError) || error.status !== 409 || !error.body || typeof error.body !== 'object') return null;
  const detail = (error.body as { detail?: unknown }).detail;
  if (!detail || typeof detail !== 'object' || (detail as { code?: unknown }).code !== 'music_session_conflict') return null;
  const session = (detail as { session?: unknown }).session;
  return session && typeof session === 'object' ? session as MusicSharedSnapshot : null;
}

/** Re-resolve logical acquisition entries without starting browser playback. */
export async function refreshMusicSharedSession(owner: string): Promise<void> {
  if (owner !== state.owner) return;
  if (sharedDirty) { await restoreMusicSharedSession(owner); return; }
  if (sharedWrite || state.sharedConflict) return;
  const current = generation, submitted = localChange, revision = state.sharedRevision;
  try {
    const server = await getMusicSharedSession();
    if (current !== generation || owner !== state.owner || submitted !== localChange
      || revision !== state.sharedRevision || sharedWrite || state.sharedConflict) return;
    applyMusicSharedSnapshot(server);
    emit({ message: server.queue.length ? 'Requested albums refreshed. Choose Play when you are ready.' : 'Requested albums are still waiting for import.' });
  } catch (error) {
    if (current === generation && owner === state.owner) emit({ message: 'Requested albums could not refresh. Your saved queue is still available.' });
  }
}

export async function restoreMusicSharedSession(owner: string): Promise<void> {
  if (sharedWrite || state.sharedConflict) return;
  const current = generation, submitted = localChange, revision = state.sharedRevision;
  try {
    const server = await getMusicSharedSession();
    if (current !== generation || owner !== state.owner || (revision !== null && submitted !== localChange)
      || revision !== state.sharedRevision || sharedWrite || state.sharedConflict) return;
    if (sharedDirty && state.sharedRevision === server.revision) { await syncMusicSharedSession(); return; }
    if (sharedDirty && state.sharedRevision === null && server.revision === 0) { state = { ...state, sharedRevision: 0 }; await syncMusicSharedSession(); return; }
    if (sharedDirty && state.sharedRevision === null && submitted === localChange) { applyMusicSharedSnapshot(server); return; }
    if (sharedDirty && state.sharedRevision !== server.revision) { emit({ sharedConflict: server, message: 'Your saved queue differs from the server. Choose which queue to keep.' }); return; }
    applyMusicSharedSnapshot(server);
  } catch (error) {
    if (current === generation && owner === state.owner) {
      if (error instanceof ApiRequestError && (error.status === 401 || error.status === 403)) stopForAccess(new Error('Sign in again to restore your music queue.'));
      else emit({ message: 'Music queue restore is unavailable. Your local queue is still available.' });
    }
  }
}

export async function syncMusicSharedSession(): Promise<void> {
  if (state.sharedConflict || !state.owner || !navigator.onLine || accessStopped || state.sharedRevision === null) return sharedWrite ?? Promise.resolve();
  sharedQueued = true;
  if (sharedWrite) return sharedWrite;
  const run = async (): Promise<void> => {
    while (sharedQueued && state.owner && navigator.onLine && !accessStopped && state.sharedRevision !== null) {
      sharedQueued = false;
      const owner = state.owner, current = generation, submitted = localChange, payload = sharedPayload(state.sharedRevision);
      const submittedEntries = state.sharedEntries;
      try {
        const saved = await putMusicSharedSession(payload);
        if (current !== generation || owner !== state.owner) return;
        // Never replay a pending edit over a visibility change.
        if (saved.removed_count) {
          sharedQueued = false;
          emit({ message: 'Some queue entries are no longer available. Review the updated queue.' });
        } else if (submitted !== localChange) {
          // A newer edit or rewind owns the live cursor. Keep its entries and bind acknowledged IDs to the submitted objects.
          emit({ history: queueHistory(saved, submittedEntries), sharedRevision: saved.revision });
          persist();
          continue;
        }
        const unchangedOrder = state.lastMove && !saved.removed_count && saved.queue.length === state.queue.length
          && saved.queue.every((track, index) => track.id === state.queue[index].id);
        const updatedUpcoming = applySharedUpcoming(saved);
        if (!updatedUpcoming && (activeController() || saved.removed_count
          || (state.undoing && saved.current_index !== state.playback.index))) {
          applyMusicSharedSnapshot(saved);
        } else {
          emit({ history: queueHistory(saved), queue: saved.queue, lastMove: unchangedOrder ? state.lastMove : null, repeat: saved.repeat, shuffle: saved.shuffle, sharedRevision: saved.revision, sharedConflict: null,
            sharedEntries: saved.entries ?? state.sharedEntries, sharedEntryIndex: saved.entry_index ?? state.sharedEntryIndex,
            unavailablePolicy: saved.unavailable_policy ?? state.unavailablePolicy,
            playback: state.playback });
          if (updatedUpcoming) applyGain();
        }
        sharedDirty = false;
        persist();
      } catch (error) {
        if (current !== generation || owner !== state.owner) return;
        const conflict = conflictSnapshot(error);
        if (conflict) emit({ sharedConflict: conflict, message: 'Your saved queue differs from the server. Choose which queue to keep.' });
        else if (error instanceof ApiRequestError && (error.status === 401 || error.status === 403)) stopForAccess(error);
        else emit({ message: 'Music queue sync is unavailable. Changes stay on this device until reconnect.' });
        return;
      }
    }
  };
  const operation = run().finally(() => { if (sharedWrite === operation) sharedWrite = null; });
  sharedWrite = operation;
  return sharedWrite;
}

function markSharedDirty(): void {
  if (adoptingShared) return;
  localChange += 1;
  sharedDirty = true;
  persist();
  if (outputTransfer === null) void syncMusicSharedSession();
}

export function useServerMusicSession(): void { if (state.sharedConflict) applyMusicSharedSnapshot(state.sharedConflict); }
export async function keepDeviceMusicSession(): Promise<void> {
  if (!state.sharedConflict) return;
  state = { ...state, history: undefined, sharedRevision: state.sharedConflict.revision, sharedConflict: null };
  sharedDirty = true;
  await syncMusicSharedSession();
}

/** The browser is already playing when this is called; only then may a remote ticket be revoked. */
export async function acknowledgeMusicBrowserOutput(ticket: string): Promise<void> {
  const owner = state.owner, current = generation;
  if (!owner || state.sharedRevision === null || musicCast()?.ticket !== ticket || !state.playback.playing) {
    throw new Error('The browser has not confirmed playback.');
  }
  const saved = await putMusicSharedSession({ ...sharedPayload(state.sharedRevision), acknowledged_output_ticket: ticket });
  if (owner !== state.owner || current !== generation || musicCast()?.ticket !== ticket) {
    throw new Error('The output changed before the browser transfer completed.');
  }
  emit({ history: queueHistory(saved, state.sharedEntries), sharedRevision: saved.revision, sharedConflict: null });
  sharedDirty = false;
  persist();
}

const completed = (playback: MusicEngineState): boolean => playback.duration > 0 && playback.position >= playback.duration - 0.5;
const completionKey = (track: MusicTrack): string => `${state.owner ?? ''}:${track.id}`;

function reportTrack(track: MusicTrack, playback: MusicEngineState, complete: boolean): void {
  if (!state.owner || !navigator.onLine || accessStopped) return;
  const key = completionKey(track);
  if (complete && lastCompleted === key) return;
  if (complete) lastCompleted = key;
  void reportProgress(track.id, { ...playback, playing: false }, complete);
}

function entryForFlatIndex(entries: readonly MusicQueueEntry[], index: number): number | null {
  let offset = 0;
  for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
    const entry = entries[entryIndex];
    const count = entry.kind === 'track' ? 1 : entry.state === 'playable' ? entry.tracks?.length ?? 0 : 0;
    if (index >= offset && index < offset + count) return entryIndex;
    offset += count;
  }
  return null;
}

function trackRefs(queue: readonly MusicTrack[]): MusicQueueEntry[] {
  return queue.map((track) => ({ kind: 'track' as const, item_id: track.id, state: 'playable' as const, tracks: [track] }));
}

// Keep the logical queue intact while a Wait edit is awaiting its server revision.
function playableSources(queue: MusicTrack[], index: number, entries = state.sharedEntries, policy = state.unavailablePolicy) {
  if (policy === 'wait') {
    let offset = 0;
    for (const entry of entries) {
      if (entry.kind === 'acquisition' && entry.state !== 'playable' && offset > index) {
        return queue.slice(0, offset).map(sourceFor);
      }
      if (entry.state === 'playable') offset += entry.tracks?.length ?? (entry.kind === 'track' ? 1 : 0);
      else if (entry.kind === 'track' && !entry.state) offset++;
    }
  }
  return queue.map(sourceFor);
}

function controllerRepeat(entries = state.sharedEntries, policy = state.unavailablePolicy, repeat = state.repeat) {
  // A canonical Wait queue may already end at the barrier.
  return repeat === 'all' && policy === 'wait'
    && entries.some(entry => entry.kind === 'acquisition' && entry.state !== 'playable') ? 'off' : repeat;
}

function replaceSuccessors(controller: PlaybackController, sources: MusicSource[], repeat: MusicRepeatMode) {
  if (engine && controller === engine) {
    engine.replaceUpcoming(sources, repeat);
  } else {
    controller.setRepeat(repeat);
    controller.replaceUpcoming(sources);
  }
}

function applySharedUpcoming(snapshot: MusicSharedSnapshot): boolean {
  const controller = activeController();
  const index = state.playback.index;
  if (!controller || index < 0 || snapshot.current_index !== index) return false;
  // A matching ID alone may be a different occurrence after pruning.
  for (let i = 0; i <= index; i++) {
    if (snapshot.queue[i]?.id !== state.queue[i]?.id) return false;
  }
  try {
    replaceSuccessors(controller, playableSources(snapshot.queue, index, snapshot.entries, snapshot.unavailable_policy),
      controllerRepeat(snapshot.entries, snapshot.unavailable_policy, snapshot.repeat));
    return true;
  }
  catch { return false; }
}

function playbackChanged(playback: MusicEngineState): void {
  if (playback.playing && state.mode === 'streaming') {
    playback = { ...playback, boundary: 'ineligible', boundaryReason: 'streaming' };
  } else if (playback.boundaryReason === 'queue end' && state.unavailablePolicy === 'wait'
      && state.sharedEntries.some((entry) => entry.kind === 'acquisition' && entry.state !== 'playable')) {
    playback = { ...playback, boundaryReason: 'waiting for import' };
  }
  const previous = state.playback;
  if (previous.index !== playback.index && previous.index >= 0) {
    const track = state.queue[previous.index];
    if (track) reportTrack(track, previous, completed(previous));
  }
  const current = state.queue[playback.index];
  if (state.owner && current) recordMusicListening(state.owner, current, playback);
  if (current && !completed(playback) && lastCompleted === completionKey(current)) lastCompleted = null;
  const entryIndex = entryForFlatIndex(state.sharedEntries, playback.index);
  emit({ playback, sharedEntryIndex: entryIndex ?? state.sharedEntryIndex });
  if (playback.index !== previous.index) applyGain();
  if (Date.now() - checkpointAt > 10_000 || previous.playing !== playback.playing || previous.index !== playback.index) void checkpointMusic();
}

function primeEngine(): MusicEngine {
  if (stream) { stream.dispose(); stream = null; }
  if (!context) {
    const Context = globalThis.AudioContext ?? (globalThis as typeof globalThis & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Context) throw new Error('This browser cannot start the music player.');
    context = new Context();
  }
  void context.resume().catch(() => undefined);
  if (!engine) engine = new MusicEngine({
    gainFor,
    createContext: () => context!,
    getAudio: async (source: MusicSource, signal: AbortSignal, report?: (input: 'saved' | Headers) => void) => {
      const owner = state.owner;
      const local = owner && !source.url.includes('?format=') ? await offlineTrack(owner, source.id).catch(() => undefined) : undefined;
      signal.throwIfAborted();
      if (owner !== state.owner) throw new DOMException('Member changed', 'AbortError');
      if (local) { report?.('saved'); return local.audio; }
      const response = await fetch(source.url, { credentials: 'same-origin', signal });
      if (!response.ok) {
        const error = Object.assign(new Error(response.status === 401 ? 'Sign in again to continue listening.' : response.status === 403 ? 'Listening access is currently unavailable.' : 'This track is unavailable.'), { status: response.status });
        if (owner === state.owner && (response.status === 401 || response.status === 403)) stopForAccess(error);
        throw error;
      }
      report?.(response.headers);
      return readMusicAudio(response, signal);
    },
    onChange: playbackChanged,
    onNaturalEnd: continueAfterNaturalEnd,
  });
  engine.setVolume(state.volume);
  engine.setCrossfade(state.crossfadeSeconds);
  return engine;
}

function primeStream(): MusicStream {
  if (engine) { engine.dispose(); engine = null; context = null; }
  if (!stream) stream = new MusicStream({ onChange: playbackChanged, onNaturalEnd: continueAfterNaturalEnd, onAccessDenied: stopForAccess });
  stream.setVolume(state.volume);
  return stream;
}

export function checkpointMusic(): Promise<void> {
  checkpointAt = Date.now();
  const track = state.queue[state.playback.index];
  markSharedDirty();
  if (track && state.owner && navigator.onLine && !accessStopped) {
    const complete = completed(state.playback);
    const key = completionKey(track);
    if (complete && lastCompleted === key) return Promise.resolve();
    if (complete) lastCompleted = key;
    return reportProgress(track.id, state.playback, complete);
  }
  return Promise.resolve();
}

async function reportProgress(id: string, playback: MusicEngineState, complete: boolean): Promise<void> {
  const owner = state.owner;
  try {
    await updatePlaybackProgress(id, { position_seconds: Math.floor(playback.position), duration_seconds: Math.round(playback.duration), completed: complete, playing: playback.playing }, { keepalive: true });
  } catch (error) {
    if (owner === state.owner && error instanceof ApiRequestError && (error.status === 401 || error.status === 403)) stopForAccess(error);
  }
}

function stopForAccess(error: Error): void {
  cancelMusicContinuation();
  accessStopped = true;
  activeController()?.pause();
  emit({ message: error.message, lastMove: null });
}

export async function readMusicAudio(response: Response, signal: AbortSignal): Promise<ArrayBuffer> {
  const tooLarge = () => new Error('This track is too large for the gapless buffer. Choose streaming playback.');
  if (Number(response.headers.get('content-length') || 0) > MAX_AUDIO_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (!response.body) {
    const bytes = await response.arrayBuffer();
    signal.throwIfAborted();
    if (bytes.byteLength > MAX_AUDIO_BYTES) throw tooLarge();
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let completedRead = false;
  let cancellation: Promise<void> | null = null;
  const cancel = (): Promise<void> => cancellation ??= reader.cancel().catch(() => undefined);
  const abort = () => { void cancel(); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const part = await reader.read();
      signal.throwIfAborted();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_AUDIO_BYTES) throw tooLarge();
      chunks.push(part.value.slice());
    }
    completedRead = true;
  } finally {
    signal.removeEventListener('abort', abort);
    if (!completedRead) await cancel();
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes.buffer as ArrayBuffer;
}

const validPeak = (peak?: number | null) => peak && Number.isFinite(peak) && peak > 0 ? peak : 0;
const albumCeilings = new WeakMap<MusicTrack[], number>();

function orderedAlbumPeak(queue: MusicTrack[]): number {
  const cached = albumCeilings.get(queue);
  if (cached !== undefined) return cached;
  const albumId = queue[0]?.album_id;
  let largest = 0;
  for (const [index, track] of queue.entries()) {
    const previous = queue[index - 1];
    if (!albumId || track.album_id !== albumId || (previous && (
      (previous.disc ?? 1) > (track.disc ?? 1)
      || (previous.disc ?? 1) === (track.disc ?? 1) && (previous.number ?? Infinity) > (track.number ?? Infinity)
    ))) {
      largest = 0;
      break;
    }
    largest = Math.max(largest, Math.max(validPeak(track.album_peak), validPeak(track.peak)) || 1);
  }
  albumCeilings.set(queue, largest);
  return largest;
}

function gainFor(index: number): number {
  if (!state.normalize) return 1;
  const track = state.queue[index];
  const albumPeak = state.shuffle ? 0 : orderedAlbumPeak(state.queue);
  const useManual = track?.gain_is_manual && track.gain_db != null;
  const useAlbum = !useManual && albumPeak > 0 && track?.album_gain_db != null;
  const gainDb = useAlbum ? track?.album_gain_db : track?.gain_db;
  const peak = useAlbum ? albumPeak : validPeak(track?.peak);
  const gain = typeof gainDb === 'number' && Number.isFinite(gainDb) ? 10 ** (gainDb / 20) : 1;
  return Math.min(Number.isFinite(gain) ? gain : 1, peak ? 1 / peak : 1);
}

function applyGain(): void {
  activeController()?.setGain(gainFor(state.playback.index));
}

export function currentMusicSampleRate(): number | null {
  return state.mode === 'gapless' && context && Number.isFinite(context.sampleRate) ? context.sampleRate : null;
}

async function stopCastForBrowserPlayback(owner: string | null, isCurrent: () => boolean): Promise<boolean> {
  try { await stopMusicCast(owner ?? undefined); }
  catch (error) {
    if (isCurrent()) emit({ message: error instanceof Error ? error.message : 'The speaker session could not be stopped.' });
    return false;
  }
  return isCurrent();
}

export async function playMusic(owner: string, request: { item_ids?: string[]; title_id?: string }, startId?: string, position = 0, shuffle = false): Promise<void> {
  setMusicOwner(owner);
  cancelMusicContinuation();
  continuationArmed = true;
  const current = ++generation;
  if (!await stopCastForBrowserPlayback(owner, () => current === generation && state.owner === owner)) return;
  const player = primeEngine();
  accessStopped = false;
  player.pause();
  emit({ message: null, mode: 'gapless', playback: { ...state.playback, loading: true } });
  try {
    const loaded = await getMusicQueue(request);
    const queue = shuffle ? shuffled(loaded) : loaded;
    if (current !== generation || owner !== state.owner) return;
    emit({ shuffle });
    await startMusicQueue(queue, Math.max(0, queue.findIndex((track) => track.id === startId)), position);
  } catch (error) {
    if (current === generation) emit({ message: error instanceof Error ? error.message : 'Music could not load.', playback: { ...state.playback, loading: false } });
  }
}

async function startMusicQueue(queue: MusicTrack[], index: number, position: number, preserveLogical = false): Promise<void> {
  if (!queue.length) { emit({ message: 'No tracks are available in this queue.' }); return; }
  if (queueNeedsStreaming(queue)) {
    await startStreamQueue(queue, index, position, preserveLogical);
  } else {
    const player = primeEngine();
    emit({ queue, message: null, mode: 'gapless', sharedEntries: preserveLogical ? state.sharedEntries : trackRefs(queue), sharedEntryIndex: preserveLogical ? entryForFlatIndex(state.sharedEntries, index) : index });
    accessStopped = false;
    lastCompleted = null;
    player.setRepeat(controllerRepeat());
    await player.play(playableSources(queue, index), index, position);
    applyGain();
    markSharedDirty();
  }
}

export async function playMusicQueue(queue: MusicTrack[], index = 0, position = 0): Promise<void> {
  cancelMusicContinuation(); continuationArmed = true;
  const owner = state.owner;
  const current = ++generation;
  if (!await stopCastForBrowserPlayback(owner, () => current === generation && state.owner === owner)) return;
  emit({ shuffle: false });
  await startMusicQueue(queue, index, position, queue === state.queue && !!state.sharedEntries.length);
}

export async function resumeMusicFromCast(queue: MusicTrack[], index: number, _position: number): Promise<void> {
  cancelMusicContinuation();
  if (outputTransfer) throw new Error('A speaker transfer is already in progress.');
  const current = ++generation;
  outputTransfer = current;
  try {
    const owner = state.owner;
    if (!owner || queue !== state.queue || !queue[index]) throw new Error('Refresh the queue before returning here.');
    const source = await pauseMusicCastForReturn(owner, index);
    if (current !== generation || queue !== state.queue || musicCast() !== source) throw new Error('The output changed during transfer.');
    await startMusicQueue(queue, index, source.position, true);
    if (current !== generation) throw new Error('Browser playback was superseded before transfer completed.');
    const target = activeController()?.getState();
    const remote = musicCast();
    if (!target?.playing || target.index !== index || !Number.isFinite(target.position)
        || Math.abs(target.position - source.position) > 0.25 || remote?.ticket !== source.ticket
        || remote.playing || remote.index !== index || Math.abs(remote.position - source.position) > 0.25 || state.queue !== queue) {
      activeController()?.pause();
      throw new Error('Browser playback could not confirm the speaker track and position.');
    }
  } finally {
    if (outputTransfer === current) outputTransfer = null;
  }
}

async function startStreamQueue(queue: MusicTrack[], index: number, position: number, preserveLogical = false): Promise<void> {
  if (!queue.length) { emit({ message: 'No tracks are available in this queue.' }); return; }
  const player = primeStream();
  emit({ queue, message: null, mode: 'streaming', sharedEntries: preserveLogical ? state.sharedEntries : trackRefs(queue), sharedEntryIndex: preserveLogical ? entryForFlatIndex(state.sharedEntries, index) : index });
  accessStopped = false;
  lastCompleted = null;
  player.setRepeat(controllerRepeat());
  await player.play(playableSources(queue, index), index, position);
  applyGain();
  markSharedDirty();
}

export async function streamMusicQueue(queue: MusicTrack[], index = 0, position = 0): Promise<void> {
  cancelMusicContinuation(); continuationArmed = true;
  const owner = state.owner;
  const current = ++generation;
  if (!await stopCastForBrowserPlayback(owner, () => current === generation && state.owner === owner)) return;
  await startStreamQueue(queue, index, position, queue === state.queue && !!state.sharedEntries.length);
}

export async function streamMusicCurrent(): Promise<void> {
  await streamMusicQueue(state.queue, Math.max(0, state.playback.index), state.playback.position);
}

/** A callback from the playback engine, never from pause, manual Next or restore. */
function continueAfterNaturalEnd(): void {
  const owner = state.owner, intent = continuationIntent, current = generation;
  const valid = () => Boolean(owner && owner === state.owner && intent === continuationIntent && current === generation
    && continuationArmed && state.continuation && navigator.onLine && !accessStopped && !state.sharedConflict
    && !musicCast() && state.repeat === 'off' && !state.playback.playing && !state.playback.loading
    && !(state.unavailablePolicy === 'wait' && state.sharedEntries.some((entry) => entry.kind === 'acquisition' && entry.state !== 'playable')));
  const atEnd = () => valid() && state.playback.index === state.queue.length - 1;
  if (!atEnd()) return;
  const anchor = state.queue[state.playback.index];
  if (!anchor) return;
  const controller = new AbortController();
  continuationRequest?.abort(); continuationRequest = controller;
  void (async () => {
    try {
      if (sharedWrite) await sharedWrite;
      if (!atEnd() || state.sharedRevision === null || sharedDirty) return;
      const revision = state.sharedRevision;
      const excluded = [...new Set([...state.queue.map((track) => track.id), ...recentRecommendations])].slice(-100);
      const preview = await getContextualMusicMix('track', anchor.id, excluded, controller.signal);
      if (!atEnd() || state.sharedRevision !== revision || controller.signal.aborted) return;
      const items = preview.items.slice(0, 12);
      if (!items.length) return;
      await appendMusicMix(owner!, items, { revision, valid: atEnd });
      if (!valid() || controller.signal.aborted || state.sharedConflict || state.sharedRevision === revision) return;
      recentRecommendations = [...new Set([...recentRecommendations, ...items.map((item) => item.id)])].slice(-100);
      await activeController()?.next();
    } catch { /* timeout, conflict and offline end the queue normally */ }
    finally { if (continuationRequest === controller) continuationRequest = null; }
  })();
}

async function serializeQueueEdit(run: () => Promise<void>): Promise<void> {
  const operation = run().finally(() => {
    if (sharedWrite !== operation) return;
    sharedWrite = null;
    emit({ updatingRecommendations: false });
    if (sharedQueued && !state.sharedConflict) void syncMusicSharedSession();
  });
  sharedWrite = operation;
  emit({ updatingRecommendations: true });
  await operation;
}

/** Remove only generated entries after the selected logical occurrence. */
export async function removeUpcomingMusicRecommendations(): Promise<void> {
  const owner = state.owner;
  if (!owner || musicCast()?.owner === owner) throw new Error('Return playback to this browser before changing the queue.');
  while (sharedWrite) await sharedWrite;
  if (owner !== state.owner || state.sharedRevision === null || state.sharedConflict || !navigator.onLine) throw new Error('Restore your shared queue before removing recommendations.');
  cancelMusicContinuation();
  const current = generation, revision = state.sharedRevision, payload = sharedPayload(revision);
  const entries = payload.entries ?? [];
  const selected = payload.entry_index ?? -1;
  const keep = (entry: typeof entries[number], index: number) => index <= selected || entry.kind !== 'track' || !entry.provenance;
  const retained = entries.filter(keep);
  if (retained.length === entries.length) return;
  const run = async () => {
    try {
      const saved = await putMusicSharedSession({ ...payload, occurrence_ids: payload.occurrence_ids?.filter((_, index) => keep(entries[index], index)), entries: retained });
      if (current !== generation || owner !== state.owner || revision !== state.sharedRevision) return;
      if (payload.unavailable_policy !== state.unavailablePolicy) saved.unavailable_policy = state.unavailablePolicy;
      if (activeController() && !applySharedUpcoming(saved)) throw new Error('The queue changed while removing tracks. Refresh your queue.');
      emit({ history: queueHistory(saved), queue: saved.queue, sharedRevision: saved.revision, sharedEntries: saved.entries ?? [], sharedEntryIndex: saved.entry_index ?? null });
      applyGain();
      persist();
    } catch (error) {
      const conflict = conflictSnapshot(error);
      if (conflict && current === generation && owner === state.owner) emit({ sharedConflict: conflict, message: 'Your saved queue differs from the server. Choose which queue to keep.' });
      throw error;
    }
  };
  await serializeQueueEdit(run);
}

/** Append a generated batch against the current revision without disturbing the active occurrence. */
export async function appendMusicMix(owner: string, items: MusicMixPreview['items'], guard?: { revision: number; valid: () => boolean }): Promise<void> {
  if (!items.length) return;
  return insertUpcoming(owner, { mix: items }, guard);
}

export async function playAlbumNext(owner: string, ids: string[]): Promise<void> {
  if (!ids.length) return;
  return insertUpcoming(owner, { album: ids });
}

async function insertUpcoming(owner: string, batch: { album: string[] } | { mix: MusicMixPreview['items'] }, guard?: { revision: number; valid: () => boolean }): Promise<void> {
  if (owner !== state.owner || musicCast()?.owner === owner) throw new Error('Return playback to this browser before changing the queue.');
  const intent = generation;
  while (sharedWrite) await sharedWrite;
  if (guard && (!guard.valid() || guard.revision !== state.sharedRevision)) return;
  if (intent !== generation || accessStopped || musicCast()?.owner === owner || owner !== state.owner || state.sharedRevision === null || state.sharedConflict || !navigator.onLine) throw new Error('Restore your shared queue before adding tracks.');
  const current = generation, revision = state.sharedRevision;
  const payload = sharedPayload(revision);
  const entries = payload.entries ?? state.queue.map((track) => ({ kind: 'track' as const, item_id: track.id }));
  const cursor = payload.entry_index ?? payload.current_index;
  if ('album' in batch) {
    if (entries.length + batch.album.length > 5000) throw new Error('The full album will not fit in the queue.');
    if (entries.length && (cursor === null || !entries[cursor])) throw new Error('Select a track before adding this album.');
    cancelMusicContinuation();
    payload.occurrence_ids?.splice((cursor ?? -1) + 1, 0, ...batch.album.map(() => null));
    entries.splice((cursor ?? -1) + 1, 0, ...batch.album.map(item_id => ({ kind: 'track' as const, item_id })));
  } else {
    const existing = new Set(state.queue.map((track) => track.id));
    for (const entry of entries) if (entry.kind === 'track') existing.add(entry.item_id);
    const additions = batch.mix.filter((item) => {
      if (existing.has(item.id)) return false;
      existing.add(item.id);
      return true;
    }).slice(0, Math.max(0, 5000 - entries.length))
      .map((item) => ({ kind: 'track' as const, item_id: item.id, provenance: { source: 'contextual_mix' as const, reason: item.reason.code } }));
    if (!additions.length) return;
    payload.occurrence_ids?.push(...additions.map(() => null));
    entries.push(...additions);
  }
  const original = state.queue;
  let accepted = false;
  const run = async () => {
    try {
      const write = { ...payload, entries, entry_index: cursor ?? 0 };
      const saved = await putMusicSharedSession(write);
      if (write.unavailable_policy !== state.unavailablePolicy) saved.unavailable_policy = state.unavailablePolicy;
      if (owner !== state.owner || revision !== state.sharedRevision) return;
      if (current !== generation || (guard && !guard.valid())) {
        // Stop or a newer play can win locally while the server accepts the append.
        // Keep its revision so the newer intent can write the next checkpoint.
        emit({ sharedRevision: saved.revision });
        persist();
        return;
      }
      // A skip or reorder during the write can change the selected occurrence,
      // even when the new track has the same ID.
      if ('album' in batch && (state.queue !== original || state.sharedEntryIndex !== payload.entry_index
        || (cursor !== null && (saved.current_index !== payload.current_index || state.playback.index !== payload.current_index))
        || saved.removed_count > 0)) {
        emit({ sharedConflict: saved, message: 'The queue changed while adding this album. Choose which queue to keep.' });
        throw new Error('Review the changed queue in the player.');
      }
      if ('album' in batch && cursor === null) {
        applyMusicSharedSnapshot(saved);
        accepted = true;
        return;
      }
      if (activeController() && !applySharedUpcoming(saved)) {
        emit({ sharedConflict: saved, message: 'The shared queue changed while playing. Choose which queue to keep.' });
        throw new Error('The queue changed while adding tracks.');
      }
      emit({ history: queueHistory(saved), queue: saved.queue, sharedRevision: saved.revision, sharedEntries: saved.entries ?? [], sharedEntryIndex: saved.entry_index ?? null, unavailablePolicy: saved.unavailable_policy ?? state.unavailablePolicy });
      applyGain();
      if (!sharedQueued) sharedDirty = false;
      persist();
      accepted = true;
    } catch (error) {
      if (current !== generation || owner !== state.owner) return;
      const conflict = conflictSnapshot(error);
      if (conflict) emit({ sharedConflict: conflict, message: 'Your saved queue differs from the server. Choose which queue to keep.' });
      throw error;
    }
  };
  await serializeQueueEdit(run);
  if ('album' in batch && !accepted) throw new Error('The queue changed. Check it before trying again.');
}

/** Start exactly the previewed order, retaining the generated reason on each entry. */
export async function playMusicMix(owner: string, items: MusicMixPreview['items']): Promise<void> {
  if (!items.length) return;
  if (owner !== state.owner || musicCast()?.owner === owner) throw new Error('Return playback to this browser before changing the queue.');
  if (sharedWrite) await sharedWrite;
  if (owner !== state.owner || state.sharedRevision === null || state.sharedConflict) throw new Error('Restore your shared queue before playing a mix.');
  cancelMusicContinuation(); continuationArmed = true;
  const current = ++generation;
  const refs: MusicQueueEntry[] = items.map((item) => ({ kind: 'track', item_id: item.id, state: 'playable', tracks: [item], provenance: { source: 'contextual_mix', reason: item.reason.code } }));
  if (current !== generation || owner !== state.owner) return;
  emit({ sharedEntries: refs, sharedEntryIndex: 0 });
  await startMusicQueue(items, 0, 0, true);
}

export async function enqueueMusicRequest(owner: string, requestId: string): Promise<void> {
  if (owner !== state.owner || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(requestId)) return;
  while (state.updatingRecommendations && sharedWrite) {
    try { await sharedWrite; } catch { break; }
  }
  if (owner !== state.owner || accessStopped) return;
  const entries = state.sharedEntries.length ? state.sharedEntries : trackRefs(state.queue);
  emit({ lastMove: null, sharedEntries: [...entries, { kind: 'acquisition', request_id: requestId }],
    sharedEntryIndex: state.sharedEntryIndex ?? Math.max(0, state.playback.index) });
  activeController()?.setRepeat(controllerRepeat());
  markSharedDirty();
}

export function setMusicUnavailablePolicy(policy: 'skip' | 'wait'): void {
  if (policy !== 'skip' && policy !== 'wait') return;
  const changed = policy !== state.unavailablePolicy;
  emit({ unavailablePolicy: policy });
  const controller = activeController();
  if (changed && controller && state.playback.index >= 0) {
    const sources = playableSources(state.queue, state.playback.index, state.sharedEntries, policy);
    replaceSuccessors(controller, sources, controllerRepeat());
  }
  markSharedDirty();
}

export const pauseMusic = (): void => {
  cancelMusicContinuation();
  if (outputTransfer) generation += 1;
  activeController()?.pause();
  if (!outputTransfer && !musicCast()) void checkpointMusic();
};
export async function toggleMusic(): Promise<void> {
  if (state.playback.playing) { pauseMusic(); return; }
  const owner = state.owner;
  cancelMusicContinuation(); continuationArmed = true;
  const current = ++generation;
  if (!await stopCastForBrowserPlayback(owner, () => current === generation && state.owner === owner)) return;
  const controller = activeController();
  if (controller && controller.getState().index >= 0) await controller.resume();
  else if (state.mode === 'streaming') await startStreamQueue(state.queue, Math.max(0, state.playback.index), state.playback.position, true);
  else await startMusicQueue(state.queue, Math.max(0, state.playback.index), state.playback.position, true);
}
export const seekMusic = async (position: number): Promise<void> => { const playing = state.playback.playing; cancelMusicContinuation(); continuationArmed = playing; await (state.mode === 'streaming' ? primeStream() : primeEngine()).seek(position); };
export const stepMusic = async (direction: 1 | -1): Promise<void> => {
  cancelMusicContinuation(); continuationArmed = true;
  const controller = activeController();
  if (!controller) {
    const index = Math.max(0, state.playback.index + direction);
    if (state.mode === 'streaming') await streamMusicQueue(state.queue, index);
    else await playMusicQueue(state.queue, index);
    return;
  }
  if (direction === 1) await controller.next(); else await controller.previous();
};
export const setMusicVolume = (volume: number): void => { emit({ volume: Math.max(0, Math.min(1, volume)) }); activeController()?.setVolume(state.volume); };
export const normalizeMusic = (normalize: boolean): void => { emit({ normalize }); applyGain(); };
export const setMusicCrossfade = (seconds: number): void => {
  const crossfadeSeconds = Number.isFinite(seconds) ? Math.max(0, Math.min(12, seconds)) : 0;
  emit({ crossfadeSeconds });
  engine?.setCrossfade(crossfadeSeconds);
};
export function setMusicSleepTimer(minutes: number | null): void {
  if (sleepTimer !== null) { globalThis.clearTimeout(sleepTimer); sleepTimer = null; }
  if (!state.owner || minutes === null || !Number.isFinite(minutes) || minutes <= 0) {
    emit({ sleepUntil: null });
    return;
  }
  const owner = state.owner;
  const sleepUntil = Date.now() + Math.min(minutes, 24 * 60) * 60_000;
  try { localStorage.setItem(`lumina:music:sleep:${owner}`, String(sleepUntil)); } catch { /* local preference only */ }
  sleepTimer = globalThis.setTimeout(() => {
    if (state.owner !== owner) return;
    pauseMusic();
    try { localStorage.removeItem(`lumina:music:sleep:${owner}`); } catch { /* local preference only */ }
    emit({ sleepUntil: null, message: 'Sleep timer paused browser playback.' });
  }, Math.max(0, sleepUntil - Date.now()));
  emit({ sleepUntil });
}
export const repeatMusic = (): void => {
  const playing = state.playback.playing;
  cancelMusicContinuation(); continuationArmed = playing;
  emit({ repeat: state.repeat === 'off' ? 'all' : state.repeat === 'all' ? 'one' : 'off' });
  activeController()?.setRepeat(controllerRepeat());
  markSharedDirty();
};
export async function closeMusic(): Promise<void> {
  cancelMusicContinuation();
  const owner = state.owner;
  // Do not use pauseMusic here: its checkpoint can race the durable clear.
  activeController()?.pause();
  await sharedWrite?.catch(() => undefined);
  if (owner !== state.owner) return;
  generation += 1;
  engine?.dispose();
  stream?.dispose();
  engine = null;
  stream = null;
  context = null;
  emit({ queue: [], playback: EMPTY_PLAYBACK, mode: 'gapless', message: null, sharedEntries: [], sharedEntryIndex: null });
  markSharedDirty();
  await syncMusicSharedSession();
}
export function reorderMusic(from: number, to: number): void {
  moveUpcoming(from, to, false);
}

function undoBlocked(): boolean {
  if (state.sharedConflict || state.updatingRecommendations || accessStopped || !state.owner) return true;
  if (musicCast() || outputTransfer || state.history?.remote) {
    emit({ message: 'Return playback to this browser before undoing a queue change.' });
    return true;
  }
  const selected = state.sharedEntryIndex;
  if (state.unavailablePolicy === 'wait' && state.sharedEntries.some((entry, index) =>
    (selected === null || index <= selected) && entry.kind === 'acquisition' && entry.state !== 'playable')) {
    emit({ message: 'Wait is blocking playback. Refresh requested albums or choose Skip first.' });
    return true;
  }
  if (!navigator.onLine || selected === null || !state.queue[state.playback.index] || !state.sharedEntries[selected]) {
    emit({ message: 'Reconnect and select a playable queue entry before undoing.' });
    return true;
  }
  return false;
}

async function undoSharedQueue(): Promise<void> {
  if (state.undoing || (!state.history?.summary && !(state.lastMove && sharedDirty)) || undoBlocked()) return;
  const owner = state.owner, current = generation;
  const valid = () => owner === state.owner && current === generation;
  const expected = sharedDirty ? null : state.history?.generation;
  emit({ undoing: true });
  try {
    cancelMusicContinuation();
    const controller = activeController();
    const before = localChange;
    if (state.playback.playing) controller?.pause();
    // Pause normally publishes a checkpoint synchronously.
    if (before === localChange) {
      const live = controller?.getState();
      if (live && live.index >= 0) emit({ playback: live, sharedEntryIndex: entryForFlatIndex(state.sharedEntries, live.index) });
      markSharedDirty();
    }
    const liveEntry = state.sharedEntries[state.sharedEntryIndex ?? -1];
    const selectedId = occurrences.get(liveEntry);
    await sharedWrite;
    if (!valid() || sharedDirty || undoBlocked()) return;
    const acknowledgedId = occurrences.get(state.sharedEntries[state.sharedEntryIndex ?? -1]);
    if (!acknowledgedId || (selectedId && selectedId !== acknowledgedId)) {
      emit({ message: 'The current queue entry changed. Review the queue before undoing.' });
      return;
    }
    const revision = state.sharedRevision, history = state.history, submitted = localChange;
    if (revision === null || !history?.summary) {
      emit({ message: 'No shared queue change is available to undo.' });
      return;
    }
    if (expected != null && history.generation !== expected) {
      emit({ message: 'The queue changed. Review the latest change before undoing.' });
      return;
    }
    await serializeQueueEdit(async () => {
      let saved: MusicSharedSnapshot;
      try {
        saved = await undoMusicSharedSession(revision, history.generation);
      } catch (error) {
        // Publish a conflict before releasing any queued checkpoint.
        const conflict = conflictSnapshot(error);
        if (!conflict) throw error;
        if (owner === state.owner && revision === state.sharedRevision) {
          emit({ sharedConflict: conflict, message: 'Undo blocked. Check the current track, output and Wait policy, then choose which queue to keep.' });
        }
        return;
      }
      if (owner !== state.owner || revision !== state.sharedRevision) return;
      if (!valid() || localChange !== submitted) {
        emit({ sharedConflict: saved, message: 'Playback changed during Undo. Choose which queue to keep.' });
        return;
      }
      applyMusicSharedSnapshot(saved);
      emit({ message: 'Queue change undone. Choose Play when ready.' });
    });
  } catch (error) {
    if (!valid()) return;
    if (error instanceof ApiRequestError && (error.status === 401 || error.status === 403)) stopForAccess(error);
    else emit({ message: 'Could not undo the shared queue change.' });
  } finally {
    if (owner === state.owner) emit({ undoing: false });
  }
}

export function undoMusicMove(): void {
  if (state.history) { void undoSharedQueue(); return; }
  const move = state.lastMove;
  if (move) moveUpcoming(move.to, move.from, true);
}

function moveUpcoming(from: number, to: number, undo: boolean): void {
  if (state.undoing || state.updatingRecommendations || state.sharedConflict || musicCast() || outputTransfer || accessStopped) return;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from === to || from >= state.queue.length) return;
  if (from <= state.playback.index || to <= state.playback.index || to < 0 || to >= state.queue.length) return;
  const entries = state.sharedEntries.length ? [...state.sharedEntries] : trackRefs(state.queue);
  const source = entryForFlatIndex(entries, from);
  const target = entryForFlatIndex(entries, to);
  if (source === null || target === null || Math.min(source, target) <= (state.sharedEntryIndex ?? -1)
    || entries.slice(Math.min(source, target), Math.max(source, target) + 1)
    .some((entry) => entry.kind !== 'track')) {
    emit({ message: 'Move tracks within the same section of the queue. Requested albums stay together.' });
    return;
  }
  const queue = [...state.queue];
  const [track] = queue.splice(from, 1);
  queue.splice(to, 0, track);
  const [entry] = entries.splice(source, 1);
  entries.splice(target, 0, entry);
  activeController()?.replaceUpcoming(playableSources(queue, state.playback.index, entries));
  emit({ queue, sharedEntries: entries, sharedEntryIndex: state.sharedEntryIndex ?? entryForFlatIndex(entries, state.playback.index),
    message: undo ? 'Queue move undone.' : null,
    lastMove: undo ? null : { from, to, summary: `Moved ${track.title} from position ${from + 1} to ${to + 1}.` } });
  applyGain();
  markSharedDirty();
}
