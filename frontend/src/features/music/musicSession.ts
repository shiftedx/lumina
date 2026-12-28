import { EMPTY_PLAYBACK, createMusicContext, messageForStatus, predictedDecodedBytes, readAudioBuffer } from './musicBuffer';
import { useSyncExternalStore } from 'react';

import { ApiRequestError, getContextualMusicMix, getMusicQueue, updatePlaybackProgress } from '../../api';
import { shuffled } from '../gallery/albumQueue';
import { forgetMusicCast, musicCast, restoreSharedMusicCast, sonosEvidence, stopMusicCast } from './musicCastSession';
import { MAX_AUDIO_BYTES, MAX_DECODED_AUDIO_BYTES, MusicPlaybackEngine as MusicEngine, type MusicEngineState, type MusicRepeatMode, type MusicSource } from './musicEngine';
import { bindOfflineMusicOwner, musicStorageGeneration } from './musicOfflineStore';
import { offlineTrack } from './musicOffline';
import { readMusicCheckpoint, storeMusicCheckpoint } from './musicCheckpoint';
import { recordMusicListening, setListeningExportOwner } from './musicListeningExport';
import { getMusicSharedSession, putMusicSharedSession, type MusicQueueEntry, type MusicSharedSnapshot } from './musicSharedSession';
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
  /** A local or server-confirmed manual queue edit. */
  queueEdited?: boolean;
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

function emptyQueue() {
  return { queue: [], playback: EMPTY_PLAYBACK, mode: 'gapless' as const, message: null, sharedEntries: [], sharedEntryIndex: null };
}

function emptySession(owner: string | null): MusicSession {
  return { ...emptyQueue(), owner, volume: 0.8, normalize: true, repeat: 'off', shuffle: false, sharedRevision: null,
    queueEdited: false, sharedConflict: null, crossfadeSeconds: 0, sleepUntil: null, unavailablePolicy: 'skip', continuation: false };
}

let state = emptySession(null);
let generation = 0;
let appliedStorageGeneration = musicStorageGeneration();
let continuationIntent = 0;
let continuationArmed = false;
let continuationRequest: AbortController | null = null;
let recentRecommendations: string[] = [];
try { state.continuation = localStorage.getItem('lumina:music:continuation') === 'true'; } catch { /* device preference */ }
function resetContinuation(armed: boolean): void {
  continuationIntent += 1;
  continuationArmed = armed;
  continuationRequest?.abort();
  continuationRequest = null;
}
export function cancelMusicContinuation(): void { resetContinuation(false); }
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
export const moveGenerations = new WeakMap<NonNullable<MusicSession['lastMove']>, number>();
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
  return useSyncExternalStore(subscribe, musicSession);
}
// Album tables only need to render when the current track changes.
export const useCurrentMusicTrack = (owner?: string) => useSyncExternalStore(subscribe,
  () => owner && owner === state.owner ? state.queue[state.playback.index]?.id : undefined);
export const musicSession = (): MusicSession => state;

/** Replacing a queue needs confirmation only when structured state says it is disruptive. */
export function requiresMusicQueueReplacementConfirmation(owner: string): boolean {
  if (owner !== state.owner) return false;
  if (!state.queue.length && !state.sharedEntries.length) return false;
  return state.queueEdited === true || state.sharedEntries.some((entry) =>
    entry.kind === 'acquisition' && entry.state !== 'playable' && entry.state !== 'failed');
}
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
const queueNeedsStreaming = (queue: readonly MusicTrack[]): boolean => queue.some((track) => {
  const bytes = predictedDecodedBytes(track.duration, track.sample_rate, track.channels);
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

function disposePlayback(): void {
  engine?.dispose();
  stream?.dispose();
  engine = null;
  stream = null;
  context = null;
}

export function setMusicOwner(owner: string | null): void {
  const storageGeneration = musicStorageGeneration();
  if (state.owner === owner && appliedStorageGeneration === storageGeneration) return;
  appliedStorageGeneration = storageGeneration;
  cancelMusicContinuation();
  recentRecommendations = [];
  const previousOwner = state.owner;
  generation += 1;
  if (previousOwner) forgetMusicCast(previousOwner);
  setListeningExportOwner(owner);
  disposePlayback();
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
  state = { ...emptySession(owner), volume: state.volume, normalize: state.normalize, crossfadeSeconds: state.crossfadeSeconds,
    history: undefined, undoing: false, updatingRecommendations: false, lastMove: null };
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
    disposePlayback();
    const entries = snapshot.entries ?? trackRefs(snapshot.queue);
    emit({ history: queueHistory(snapshot, entries), queue: snapshot.queue, repeat: snapshot.repeat, shuffle: snapshot.shuffle,
      sharedRevision: snapshot.revision, sharedConflict: null, sharedEntries: entries, sharedEntryIndex: snapshot.entry_index ?? snapshot.current_index,
      queueEdited: snapshot.queue_edited ?? false, unavailablePolicy: snapshot.unavailable_policy ?? 'skip', playback: { ...EMPTY_PLAYBACK, index: snapshot.current_index ?? -1, position: snapshot.position_seconds } });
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

export function reportConflict(conflict: MusicSharedSnapshot): void {
  emit({ sharedConflict: conflict, message: 'Your saved queue differs from the server. Choose which queue to keep.' });
}

function conflictSnapshot(error: unknown): MusicSharedSnapshot | null {
  if (!(error instanceof ApiRequestError) || error.status !== 409 || !error.body || typeof error.body !== 'object') return null;
  const detail = (error.body as { detail?: unknown }).detail;
  if (!detail || typeof detail !== 'object' || (detail as { code?: unknown }).code !== 'music_session_conflict') return null;
  const session = (detail as { session?: unknown }).session;
  return session && typeof session === 'object' ? session as MusicSharedSnapshot : null;
}

/** Re-resolve logical acquisition entries without starting browser playback. */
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
      const submittedEntries = state.sharedEntries, move = state.lastMove;
      try {
        const saved = await putMusicSharedSession(payload);
        if (current !== generation || owner !== state.owner) return;
        // Only the first acknowledgment of this move can identify its inverse.
        if (move && !moveGenerations.has(move) && saved.queue_generation === saved.revision && saved.undo_summary) {
          moveGenerations.set(move, saved.revision);
        }
        // Never replay a pending edit over a visibility change.
        if (saved.removed_count) {
          sharedQueued = false;
          emit({ message: 'Some queue entries are no longer available. Review the updated queue.' });
        } else if (submitted !== localChange) {
          // A newer edit or rewind owns the live cursor. Keep its entries and bind acknowledged IDs to the submitted objects.
          const history = queueHistory(saved, submittedEntries);
          if (history && (submittedEntries !== state.sharedEntries || payload.unavailable_policy !== state.unavailablePolicy)) {
            history.summary = null;
          }
          emit({ history, sharedRevision: saved.revision });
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
            queueEdited: saved.queue_edited ?? state.queueEdited,
            unavailablePolicy: saved.unavailable_policy ?? state.unavailablePolicy,
            playback: state.playback });
          if (updatedUpcoming) applyGain();
        }
        sharedDirty = false;
        persist();
      } catch (error) {
        if (current !== generation || owner !== state.owner) return;
        const conflict = conflictSnapshot(error);
        if (conflict) reportConflict(conflict);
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

export async function keepDeviceMusicSession(): Promise<void> {
  const conflict = state.sharedConflict;
  if (!conflict) return;
  const ids = conflict.occurrence_ids;
  const entries = state.sharedEntries.length ? state.sharedEntries : trackRefs(state.queue);
  let history: MusicSession['history'];
  if (ids && conflict.queue_generation != null) {
    const server = conflict.entries ?? trackRefs(conflict.queue);
    const known = new Map(ids.map((id, index) => [id, server[index]]));
    if (ids.length !== server.length || known.size !== ids.length) {
      emit({ message: 'Server queue identities are inconsistent. Review the server queue.' });
      return;
    }
    const unmatched = entries.filter(entry => {
      const id = occurrences.get(entry);
      const ref = id && known.get(id);
      if (!id || !ref || !(entry.kind === 'track'
        ? ref.kind === 'track' && ref.item_id === entry.item_id
        : ref.kind === 'acquisition' && ref.request_id === entry.request_id)) return true;
      known.delete(id);
      return false;
    });
    if (unmatched.length && !window.confirm('Some queue entries cannot be matched to the server. Keep all device entries and assign new identities to unmatched entries?')) return;
    unmatched.forEach(entry => occurrences.delete(entry));
    history = { generation: conflict.queue_generation, remote: conflict.active_output.kind !== 'browser' };
  } else if (state.history || ids || conflict.queue_generation != null) {
    emit({ message: 'Server queue identities are missing. Review the server queue before continuing.' });
    return;
  }
  state = { ...state, sharedEntries: entries, history, sharedRevision: conflict.revision, sharedConflict: null };
  sharedDirty = true;
  await syncMusicSharedSession();
}

export function finishOutputTransfer(): void {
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
      if (waitingForImport(entry) && offset > index) {
        return queue.slice(0, offset).map(sourceFor);
      }
      if (entry.state === 'playable') offset += entry.tracks?.length ?? (entry.kind === 'track' ? 1 : 0);
      else if (entry.kind === 'track' && !entry.state) offset++;
    }
  }
  return queue.map(sourceFor);
}

const waitingForImport = (entry: MusicQueueEntry) => entry.kind === 'acquisition' && entry.state !== 'playable';

function controllerRepeat(entries = state.sharedEntries, policy = state.unavailablePolicy, repeat = state.repeat) {
  // A canonical Wait queue may already end at the barrier.
  return repeat === 'all' && policy === 'wait'
    && entries.some(waitingForImport) ? 'off' : repeat;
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
      && state.sharedEntries.some(waitingForImport)) {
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
    context = createMusicContext();
    if (!context) throw new Error('This browser cannot start the music player.');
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
        const error = Object.assign(new Error(messageForStatus(response.status)), { status: response.status });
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
  return readAudioBuffer(response, signal, MAX_AUDIO_BYTES, tooLarge, () => signal.throwIfAborted());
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

async function stopCastForBrowserPlayback(owner: string | null, current: number): Promise<boolean> {
  const isCurrent = () => current === generation && state.owner === owner;
  try { await stopMusicCast(owner ?? undefined); }
  catch (error) {
    if (isCurrent()) emit({ message: error instanceof Error ? error.message : 'The speaker session could not be stopped.' });
    return false;
  }
  return isCurrent();
}

export async function playMusic(owner: string, request: { item_ids?: string[]; title_id?: string }, startId?: string, position = 0, shuffle = false): Promise<void> {
  setMusicOwner(owner);
  resetContinuation(true);
  const current = ++generation;
  if (!await stopCastForBrowserPlayback(owner, current)) return;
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

export async function playMusicQueue(queue: MusicTrack[], index = 0, position = 0, forceStream = false): Promise<void> {
  resetContinuation(true);
  const owner = state.owner;
  const current = ++generation;
  if (!await stopCastForBrowserPlayback(owner, current)) return;
  if (!forceStream) emit({ shuffle: false });
  await startMusicQueue(queue, index, position, queue === state.queue && !!state.sharedEntries.length, forceStream);
}

async function startMusicQueue(queue: MusicTrack[], index: number, position: number, preserveLogical = false, forceStream = false): Promise<void> {
  if (!queue.length) { emit({ message: 'No tracks are available in this queue.' }); return; }
  const streaming = forceStream || queueNeedsStreaming(queue);
  const player = streaming ? primeStream() : primeEngine();
  emit({ queue, message: null, mode: streaming ? 'streaming' : 'gapless', sharedEntries: preserveLogical ? state.sharedEntries : trackRefs(queue),
    sharedEntryIndex: preserveLogical ? entryForFlatIndex(state.sharedEntries, index) : index, queueEdited: preserveLogical ? state.queueEdited : false });
  accessStopped = false;
  lastCompleted = null;
  player.setRepeat(controllerRepeat());
  await player.play(playableSources(queue, index), index, position);
  applyGain();
  markSharedDirty();
}

/** A callback from the playback engine, never from pause, manual Next or restore. */
function continueAfterNaturalEnd(): void {
  const owner = state.owner, intent = continuationIntent, current = generation;
  const valid = () => Boolean(owner && owner === state.owner && intent === continuationIntent && current === generation
    && continuationArmed && state.continuation && navigator.onLine && !accessStopped && !state.sharedConflict
    && !musicCast() && state.repeat === 'off' && !state.playback.playing && !state.playback.loading
    && !(state.unavailablePolicy === 'wait' && state.sharedEntries.some(waitingForImport)));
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
      emit({ history: queueHistory(saved), queue: saved.queue, sharedRevision: saved.revision, sharedEntries: saved.entries ?? [], sharedEntryIndex: saved.entry_index ?? null, queueEdited: saved.queue_edited ?? state.queueEdited, unavailablePolicy: saved.unavailable_policy ?? state.unavailablePolicy });
      applyGain();
      if (!sharedQueued) sharedDirty = false;
      persist();
      accepted = true;
    } catch (error) {
      if (current !== generation || owner !== state.owner) return;
      const conflict = conflictSnapshot(error);
      if (conflict) reportConflict(conflict);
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
  resetContinuation(true);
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

export const pauseMusic = (): void => {
  cancelMusicContinuation();
  if (outputTransfer) generation += 1;
  activeController()?.pause();
  if (!outputTransfer && !musicCast()) void checkpointMusic();
};
export async function toggleMusic(): Promise<void> {
  if (state.playback.playing) { pauseMusic(); return; }
  const owner = state.owner;
  resetContinuation(true);
  const current = ++generation;
  if (!await stopCastForBrowserPlayback(owner, current)) return;
  const controller = activeController();
  if (controller && controller.getState().index >= 0) await controller.resume();
  else await startMusicQueue(state.queue, Math.max(0, state.playback.index), state.playback.position, true, state.mode === 'streaming');
}
export const seekMusic = async (position: number): Promise<void> => { resetContinuation(state.playback.playing); await (state.mode === 'streaming' ? primeStream() : primeEngine()).seek(position); };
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
export async function closeMusic(): Promise<void> {
  cancelMusicContinuation();
  const owner = state.owner;
  // Do not use pauseMusic here: its checkpoint can race the durable clear.
  activeController()?.pause();
  await sharedWrite?.catch(() => undefined);
  if (owner !== state.owner) return;
  generation += 1;
  disposePlayback();
  emit(emptyQueue());
  markSharedDirty();
  await syncMusicSharedSession();
}

// Live bindings keep player commands on the same revision and playback clock across awaits.
export {
  resetContinuation, engine, context, state, generation, localChange, sharedDirty, sharedWrite, outputTransfer, accessStopped, occurrences,
  emit, activeController, applyGain, persist, markSharedDirty, stopForAccess, queueHistory, sharedPayload,
  conflictSnapshot, applySharedUpcoming, serializeQueueEdit, trackRefs, entryForFlatIndex, playableSources,
  replaceSuccessors, controllerRepeat, startMusicQueue,
};

export function beginOutputTransfer(): number {
  if (outputTransfer) throw new Error('A speaker transfer is already in progress.');
  outputTransfer = ++generation;
  return outputTransfer;
}

export function endOutputTransfer(current: number): void {
  if (outputTransfer === current) outputTransfer = null;
}
