import { requestJson } from '../../api';
import type { MusicRepeatMode } from './musicEngine';
import type { MusicTrack } from './musicTypes';

export type MusicQueueProvenance = {
  source: 'contextual_mix';
  reason: 'seed_track' | 'same_artist' | 'shared_genre';
};

type MusicTrackRef = { kind: 'track'; item_id: string; provenance?: MusicQueueProvenance };

export type MusicQueueEntry = (MusicTrackRef & { state?: 'playable'; tracks?: MusicTrack[] })
  | { kind: 'acquisition'; request_id: string; state?: 'playable' | 'pending_approval' | 'requested' | 'downloading' | 'awaiting_import' | 'failed'; name?: string; message?: string; tracks?: MusicTrack[] };

export type MusicSharedSnapshot = {
  occurrence_ids?: string[] | null;
  queue_generation?: number | null;
  undo_summary?: string | null;
  /** Structural queue edits, supplied only by history-enabled server snapshots. */
  queue_edited?: boolean;
  revision: number;
  queue: MusicTrack[];
  current_index: number | null;
  position_seconds: number;
  repeat: MusicRepeatMode;
  shuffle: boolean;
  active_output: { kind: 'browser' } | { kind: 'sonos'; ticket_id: string; speaker_id: string; queue_indices: number[] };
  updated_at: string | null;
  removed_count: number;
  entries?: MusicQueueEntry[];
  entry_index?: number | null;
  unavailable_policy?: 'skip' | 'wait';
};

export type MusicSharedWrite = {
  occurrence_ids?: (string | null)[];
  base_revision: number;
  item_ids: string[];
  current_index: number | null;
  position_seconds: number;
  repeat: MusicRepeatMode;
  shuffle: boolean;
  active_output: { kind: 'browser' };
  acknowledged_output_ticket?: string;
  entries?: Array<MusicTrackRef | { kind: 'acquisition'; request_id: string }>;
  entry_index?: number | null;
  unavailable_policy?: 'skip' | 'wait';
};

function validateOutput(snapshot: MusicSharedSnapshot): MusicSharedSnapshot {
  const output = snapshot.active_output;
  if (output?.kind === 'sonos' && typeof output.ticket_id === 'string' && output.ticket_id
      && typeof output.speaker_id === 'string' && output.speaker_id
      && Array.isArray(output.queue_indices) && output.queue_indices.length
      && output.queue_indices.every((index, i, indices) => Number.isInteger(index)
        && index >= 0 && index < snapshot.queue.length && (!i || index > indices[i - 1]))) {
    return { ...snapshot, active_output: { kind: 'sonos', ticket_id: output.ticket_id,
      speaker_id: output.speaker_id, queue_indices: output.queue_indices } };
  }
  return { ...snapshot, active_output: { kind: 'browser' } };
}

export const getMusicSharedSession = () => requestJson<MusicSharedSnapshot>('/api/me/music-session').then(validateOutput);
export const putMusicSharedSession = (body: MusicSharedWrite) => requestJson<MusicSharedSnapshot>('/api/me/music-session', { method: 'PUT', body: JSON.stringify(body) }).then(validateOutput);

export const undoMusicSharedSession = (base_revision: number, queue_generation: number) =>
  requestJson<MusicSharedSnapshot>('/api/me/music-session/undo', {
    method: 'POST', body: JSON.stringify({ base_revision, queue_generation }),
  }).then(validateOutput);
