import { ApiRequestError } from '../../api';
import { musicCast, pauseMusicCastForReturn } from './musicCastControls';
import { getMusicSharedSession, putMusicSharedSession, undoMusicSharedSession, type MusicQueueEntry, type MusicSharedSnapshot } from './musicSharedSession';
import type { MusicTrack } from './musicTypes';
import {
  type MusicSession, useMusicSession as useSessionSnapshot, resetContinuation, playMusicQueue,
  engine, context, finishOutputTransfer, state, generation, localChange, sharedDirty, sharedWrite, outputTransfer, accessStopped, occurrences, moveGenerations,
  emit, activeController, applyGain, persist, markSharedDirty, stopForAccess, queueHistory, sharedPayload,
  reportConflict, conflictSnapshot, applySharedUpcoming, serializeQueueEdit, trackRefs, entryForFlatIndex, playableSources,
  replaceSuccessors, controllerRepeat, startMusicQueue,
  applyMusicSharedSnapshot, cancelMusicContinuation, restoreMusicSharedSession, beginOutputTransfer, endOutputTransfer,
} from './musicSession';

export * from './musicSession';

// Playback ticks retain queue/entry array identity. Remember the expensive
// logical-queue validation by those immutable identities so a render-facing
// capability check stays constant-time.
const shuffleEligibility = new WeakMap<MusicTrack[], WeakMap<MusicQueueEntry[], boolean>>();

export type MusicFavoriteMutation = Readonly<{ owner: string | null; generation: number }>;

/** Captures the account and queue generation that authorized a favorite mutation. */
export function beginMusicFavoriteMutation(): MusicFavoriteMutation {
  return { owner: state.owner, generation };
}

export function isMusicFavoriteMutationCurrent(mutation: MusicFavoriteMutation): boolean {
  return mutation.owner === state.owner && mutation.generation === generation;
}

/**
 * Mirrors an accepted member favorite into every queued occurrence without
 * invalidating the shared queue. A reply from a previous account/session is
 * deliberately ignored.
 */
export function applyMusicFavoriteMutation(
  mutation: MusicFavoriteMutation,
  itemId: string,
  favorite: boolean,
): boolean {
  if (!isMusicFavoriteMutationCurrent(mutation)) return false;
  let changed = false;
  const queue = state.queue.map((track) => {
    if (track.id !== itemId || Boolean(track.is_favorite) === favorite) return track;
    changed = true;
    return { ...track, is_favorite: favorite };
  });
  if (changed) {
    emit({ queue });
    persist();
  }
  return true;
}

/** The active session's state after a stale favorite reply, if it still has this item. */
export function currentMusicFavorite(itemId: string): boolean | undefined {
  return state.queue.find((track) => track.id === itemId)?.is_favorite;
}

function shuffleBaseIndex(): number | null {
  const current = state.playback.index;
  if (state.undoing || state.updatingRecommendations || state.sharedConflict || accessStopped
    || musicCast() || outputTransfer || state.history?.remote) return null;
  return Number.isInteger(current) && current >= 0 && current < state.queue.length - 2 ? current : null;
}

function logicalShuffleEntriesAreValid(queue: MusicTrack[], entries: readonly MusicQueueEntry[], current: number): boolean {
  return entries.length === queue.length && (state.sharedEntryIndex === null || state.sharedEntryIndex === current)
    && entries.every((entry, index) => entry.kind === 'track' && entry.item_id === queue[index]?.id);
}

function cachedLogicalShuffleEntriesAreValid(queue: MusicTrack[], entries: MusicQueueEntry[], current: number): boolean {
  let byEntries = shuffleEligibility.get(queue);
  if (!byEntries) { byEntries = new WeakMap(); shuffleEligibility.set(queue, byEntries); }
  const known = byEntries.get(entries);
  if (known !== undefined) return known && (state.sharedEntryIndex === null || state.sharedEntryIndex === current);
  const valid = logicalShuffleEntriesAreValid(queue, entries, current);
  byEntries.set(entries, valid);
  return valid;
}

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

export async function resumeMusicFromCast(queue: MusicTrack[], index: number, _position: number): Promise<void> {
  cancelMusicContinuation();
  const current = beginOutputTransfer();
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
    endOutputTransfer(current);
  }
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
      emit({ history: queueHistory(saved), queue: saved.queue, sharedRevision: saved.revision, sharedEntries: saved.entries ?? [],
        sharedEntryIndex: saved.entry_index ?? null, queueEdited: saved.queue_edited ?? state.queueEdited });
      applyGain();
      persist();
    } catch (error) {
      const conflict = conflictSnapshot(error);
      if (conflict && current === generation && owner === state.owner) reportConflict(conflict);
      throw error;
    }
  };
  await serializeQueueEdit(run);
}

export function setMusicUnavailablePolicy(policy: 'skip' | 'wait'): void {
  if (policy !== 'skip' && policy !== 'wait') return;
  if (policy === state.unavailablePolicy) return;
  emit({ unavailablePolicy: policy, lastMove: null });
  const controller = activeController();
  if (controller && state.playback.index >= 0) {
    const sources = playableSources(state.queue, state.playback.index, state.sharedEntries, policy);
    replaceSuccessors(controller, sources, controllerRepeat());
  }
  markSharedDirty();
}

export function reorderMusic(from: number, to: number): void {
  moveUpcoming(from, to, false);
}

/** Whether the local browser can reshuffle only tracks after the live cursor. */
export function canShuffleUpcomingMusic(): boolean {
  const current = shuffleBaseIndex();
  if (current === null) return false;
  // No logical entries is the normal local queue shape and needs no allocation
  // or scan. When entries exist, cache their immutable identity validation.
  return !state.sharedEntries.length || cachedLogicalShuffleEntriesAreValid(state.queue, state.sharedEntries, current);
}

/** Shuffle only future tracks, retaining the live occurrence and its position. */
export function shuffleUpcomingMusic(): boolean {
  if (!canShuffleUpcomingMusic()) return false;
  const current = state.playback.index;
  const entries = state.sharedEntries.length ? [...state.sharedEntries] : trackRefs(state.queue);
  // Recheck the complete mapping at the mutation boundary. This protects the
  // action if a caller handed us a mutable array despite the session contract.
  if (!logicalShuffleEntriesAreValid(state.queue, entries, current)) return false;
  const upcoming = state.queue.slice(current + 1).map((track, index) => ({ track, entry: entries[current + 1 + index] }));
  for (let index = upcoming.length - 1; index > 0; index -= 1) {
    const selected = Math.floor(Math.random() * (index + 1));
    [upcoming[index], upcoming[selected]] = [upcoming[selected], upcoming[index]];
  }
  // A random permutation can be the input order. An explicit Shuffle action
  // must still change the upcoming occurrence order, including a two-track run.
  if (upcoming.every(({ entry }, index) => entry === entries[current + 1 + index])) upcoming.push(upcoming.shift()!);
  const queue = [...state.queue.slice(0, current + 1), ...upcoming.map(({ track }) => track)];
  const shuffledEntries = [...entries.slice(0, current + 1), ...upcoming.map(({ entry }) => entry)];
  // replaceUpcoming updates only successors; it intentionally never reloads or
  // seeks the audible track at the current cursor.
  const controller = activeController();
  if (controller) replaceSuccessors(controller, playableSources(queue, current, shuffledEntries), controllerRepeat(shuffledEntries));
  emit({ queue, sharedEntries: shuffledEntries, sharedEntryIndex: entryForFlatIndex(shuffledEntries, current),
    shuffle: true, queueEdited: true, lastMove: null, message: 'Upcoming tracks shuffled.' });
  applyGain();
  markSharedDirty();
  return true;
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
  const pendingMove = state.history?.summary ? null : state.lastMove;
  const expected = state.history?.generation;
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
    if (pendingMove ? pendingMove !== state.lastMove || history.generation !== moveGenerations.get(pendingMove)
      : history.generation !== expected) {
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
    lastMove: undo ? null : { from, to, summary: `Moved ${track.title} from position ${from + 1} to ${to + 1}.` },
    ...(undo ? {} : { queueEdited: true }) });
  applyGain();
  markSharedDirty();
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
  emit({ history: queueHistory(saved, state.sharedEntries), sharedRevision: saved.revision, sharedConflict: null,
    queueEdited: saved.queue_edited ?? state.queueEdited });
  finishOutputTransfer();
}

export function currentMusicSampleRate(): number | null {
  return state.mode === 'gapless' && context && Number.isFinite(context.sampleRate) ? context.sampleRate : null;
}

export async function streamMusicCurrent(): Promise<void> {
  await streamMusicQueue(state.queue, Math.max(0, state.playback.index), state.playback.position);
}

export const setMusicVolume = (volume: number): void => { emit({ volume: Math.max(0, Math.min(1, volume)) }); activeController()?.setVolume(state.volume); };
export const normalizeMusic = (normalize: boolean): void => { emit({ normalize }); applyGain(); };
export const setMusicCrossfade = (seconds: number): void => {
  const crossfadeSeconds = Number.isFinite(seconds) ? Math.max(0, Math.min(12, seconds)) : 0;
  emit({ crossfadeSeconds });
  engine?.setCrossfade(crossfadeSeconds);
};

export function useMusicSession(): MusicSession {
  const session = useSessionSnapshot();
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

export const stepMusic = async (direction: 1 | -1): Promise<void> => {
  resetContinuation(true);
  const controller = activeController();
  if (!controller) {
    const index = Math.max(0, state.playback.index + direction);
    await playMusicQueue(state.queue, index, 0, state.mode === 'streaming');
    return;
  }
  if (direction === 1) await controller.next(); else await controller.previous();
};

export const repeatMusic = (): void => {
  resetContinuation(state.playback.playing);
  emit({ repeat: state.repeat === 'off' ? 'all' : state.repeat === 'all' ? 'one' : 'off' });
  activeController()?.setRepeat(controllerRepeat());
  markSharedDirty();
};

export function streamMusicQueue(queue: MusicTrack[], index = 0, position = 0): Promise<void> {
  return playMusicQueue(queue, index, position, true);
}

export function useServerMusicSession(): void { if (state.sharedConflict) applyMusicSharedSnapshot(state.sharedConflict); }
