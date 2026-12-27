import type { MusicEvidence } from './musicTypes';
import { useSyncExternalStore } from 'react';

import { ApiRequestError, controlMusicCast, getMusicCastStatus } from '../../api';
import { getMusicSharedSession } from './musicSharedSession';

export interface MusicCastSession {
  owner: string;
  ticket: string;
  name: string;
  playing: boolean;
  /** Index in the full browser queue represented by Sonos track number 1. */
  baseIndex: number;
  queueIndices?: number[];
  index: number;
  position: number;
  duration: number;
  volume: number | null;
  queued: number;
  onAccessLost?: (index: number, position: number) => void;
}

type CastStatus = { transport_state?: unknown; state?: unknown; volume?: unknown; position_seconds?: unknown; track?: { duration_seconds?: unknown; position_seconds?: unknown; track_number?: unknown } | null };

const OWNER = /^[A-Za-z0-9_-]{1,128}$/;
const TICKET = /^[A-Za-z0-9_-]{1,256}$/;
const finite = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
const boundedInteger = (value: unknown, minimum: number, maximum: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= maximum;

let current: MusicCastSession | null = null;
let recovery: Pick<MusicCastSession, 'owner' | 'ticket' | 'onAccessLost' | 'index' | 'position'> | null = null;
let browserOwner: string | null = null;
let restoreGeneration = 0;
let restoringOwner: string | null = null;
let lifecycleGeneration = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const notify = () => listeners.forEach((listener) => listener());

function validSession(value: unknown, owner?: string): value is MusicCastSession {
  if (!value || typeof value !== 'object') return false;
  const cast = value as Partial<MusicCastSession>;
  return typeof cast.owner === 'string' && OWNER.test(cast.owner) && (!owner || cast.owner === owner)
    && typeof cast.ticket === 'string' && TICKET.test(cast.ticket)
    && typeof cast.name === 'string' && cast.name.length > 0 && cast.name.length <= 120
    && typeof cast.playing === 'boolean'
    && boundedInteger(cast.baseIndex, 0, 5000)
    && boundedInteger(cast.index, 0, 5000)
    && typeof cast.position === 'number' && Number.isFinite(cast.position) && cast.position >= 0 && cast.position <= 7 * 24 * 60 * 60
    && typeof cast.duration === 'number' && Number.isFinite(cast.duration) && cast.duration >= 0 && cast.duration <= 7 * 24 * 60 * 60
    && (cast.volume === null || typeof cast.volume === 'number' && Number.isFinite(cast.volume) && cast.volume >= 0 && cast.volume <= 1)
    && boundedInteger(cast.queued, 1, 100)
    && (!cast.queueIndices || Array.isArray(cast.queueIndices) && cast.queueIndices.length === cast.queued && cast.queueIndices.every((value, i, indices) =>
      boundedInteger(value, 0, 5000) && (i === 0 || value > indices[i - 1])) && cast.queueIndices.includes(cast.index));
}

let observedPlaying = false;

// Only a successful live status, never a restored descriptor or optimistic control.
export function sonosEvidence(): MusicEvidence | null {
  if (!current || !observedPlaying) return null;
  return {
    mode: { state: 'observed', origin: 'transport', value: 'streaming' },
    source: { state: 'unknown', origin: 'manifest' }, delivered: { state: 'unknown', origin: 'asset' },
    processing: { state: 'unknown', origin: 'engine' }, gainLinear: { state: 'unknown', origin: 'engine' },
    systemRoute: { state: 'observed', origin: 'receiver', value: 'sonos' },
    receiver: { state: 'unknown', origin: 'receiver' },
  };
}

function replaceCurrent(value: MusicCastSession | null, live = false): void {
  observedPlaying = live && value?.playing === true;
  if (!value || recovery?.ticket !== value.ticket || recovery.owner !== value.owner) recovery = null;
  if (live && value && recovery) {
    recovery.index = value.index;
    recovery.position = value.position;
  }
  current = value;
  notify();
}

function statusCode(error: unknown): number | null {
  if (error instanceof ApiRequestError) return error.status;
  if (!error || typeof error !== 'object') return null;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' ? status : null;
}

function terminalStatusError(error: unknown): boolean {
  const status = statusCode(error);
  return status === 401 || status === 403 || status === 404;
}

function statusSession(session: MusicCastSession, raw: unknown): MusicCastSession | null {
  const status = (raw && typeof raw === 'object' ? raw : {}) as CastStatus;
  const trackNumber = status.track?.track_number;
  const position = finite(status.track?.position_seconds) ?? finite(status.position_seconds);
  if (!boundedInteger(trackNumber, 1, session.queued) || position === null || position < 0 || position > 604800) return null;
  const index = session.queueIndices?.[trackNumber - 1] ?? session.baseIndex + trackNumber - 1;
  const duration = finite(status.track?.duration_seconds) ?? (index === session.index ? session.duration : 0);
  const volume = finite(status.volume);
  return {
    ...session,
    index,
    position: Math.max(0, position),
    duration: Math.max(0, duration),
    volume: volume === null ? session.volume : Math.max(0, Math.min(1, volume > 1 ? volume / 100 : volume)),
    playing: status.transport_state === 'PLAYING' || status.state === 'PLAYING',
  };
}

export const musicCast = (): MusicCastSession | null => current;
export const useMusicCast = (): MusicCastSession | null => useSyncExternalStore(subscribe, musicCast);

export function captureCastLifecycle(): () => boolean {
  const generation = lifecycleGeneration;
  return () => generation === lifecycleGeneration;
}

export function setMusicCast(value: MusicCastSession | null): void {
  browserOwner = null;
  lifecycleGeneration += 1;
  restoreGeneration += 1;
  restoringOwner = null;
  if (!value) return replaceCurrent(null);
  if (!validSession(value)) return;
  replaceCurrent(value);
}

export function forgetMusicCast(owner: string): void {
  browserOwner = null;
  lifecycleGeneration += 1;
  restoreGeneration += 1;
  restoringOwner = null;
  if (current?.owner === owner) replaceCurrent(null);
}

export function updateMusicCastStatus(ticket: string, raw: unknown): void {
  if (!current || current.ticket !== ticket) return;
  restoreGeneration += 1;
  restoringOwner = null;
  const confirmed = statusSession(current, raw);
  if (confirmed) replaceCurrent(confirmed, true);
  else replaceCurrent({ ...current, playing: false });
}

/** Returns true when an expired or forbidden ticket was cleared. Transient failures retain the controller. */
export function handleMusicCastStatusError(ticket: string, error: unknown): boolean {
  if (current?.ticket !== ticket) return false;
  if (!terminalStatusError(error)) {
    restoreGeneration += 1;
    restoringOwner = null;
    if (current.playing) replaceCurrent({ ...current, playing: false });
    return false;
  }
  const { owner } = current;
  const recover = recovery?.ticket === ticket && recovery.owner === owner ? recovery : undefined;
  forgetMusicCast(owner);
  recover?.onAccessLost?.(recover.index, recover.position);
  return true;
}

/** Validate a server-restored descriptor before publishing speaker controls. */
export async function restoreSharedMusicCast(value: MusicCastSession): Promise<void> {
  browserOwner = null;
  if (!validSession(value)) return;
  const generation = ++restoreGeneration;
  restoringOwner = value.owner;
  if (value.onAccessLost && recovery?.onAccessLost !== value.onAccessLost) {
    const { owner, ticket, index, position, onAccessLost } = value;
    recovery = { owner, ticket, index, position, onAccessLost };
  }
  try {
    const status = await getMusicCastStatus(value.ticket);
    if (generation !== restoreGeneration) return;
    const confirmed = statusSession(value, status);
    if (confirmed) replaceCurrent(confirmed, true);
    else if (current?.ticket === value.ticket) replaceCurrent({ ...current, playing: false });
  } catch (error) {
    if (generation !== restoreGeneration) return;
    handleMusicCastStatusError(value.ticket, error);
    // A descriptor alone cannot establish a controller. Existing controllers
    // survive transient failures so ordinary status polling can retry.
  } finally {
    if (generation === restoreGeneration) restoringOwner = null;
  }
}

/** Restore the authenticated shared-session controller for an owner. */
export async function restoreMusicCast(owner: string): Promise<void> {
  if (current?.owner !== owner) {
    if (browserOwner !== owner) browserOwner = null;
    if (!current && restoringOwner === owner) return;
    lifecycleGeneration += 1;
    restoreGeneration += 1;
    restoringOwner = null;
    if (current) replaceCurrent(null);
    return;
  }
  await restoreSharedMusicCast(current);
}

/** Keep the grant until local playback succeeds, but never start over a live speaker. */
export async function pauseMusicCastForReturn(owner: string, index: number): Promise<MusicCastSession> {
  const source = current;
  const generation = lifecycleGeneration;
  const stale = () => generation !== lifecycleGeneration || current?.owner !== owner || current.ticket !== source?.ticket || current.index !== index;
  if (!source || stale()) throw new Error('The speaker changed. Refresh its status before returning here.');
  let status: Record<string, unknown>;
  try {
    await controlMusicCast(source.ticket, 'pause');
    if (stale()) throw new Error('The speaker changed during transfer.');
    status = await getMusicCastStatus(source.ticket);
  } catch (error) {
    if (!stale()) handleMusicCastStatusError(source.ticket, error);
    throw error;
  }
  const confirmed = statusSession(source, status);
  if (stale() || !confirmed || confirmed.playing || (status.transport_state ?? status.state) !== 'PAUSED_PLAYBACK' || status.playing === true) {
    throw new Error('The speaker has not confirmed Pause. Retry before returning here.');
  }
  restoreGeneration += 1;
  restoringOwner = null;
  replaceCurrent(confirmed, true);
  if (confirmed.index !== index) throw new Error('The speaker changed tracks. Check the track and try again.');
  return confirmed;
}

export async function stopMusicCast(owner?: string): Promise<void> {
  const generation = lifecycleGeneration;
  if (owner && current && current.owner !== owner) return;
  restoreGeneration += 1;
  restoringOwner = null;
  const leaving = current;
  let ticket = leaving?.ticket;
  if (!ticket && owner && OWNER.test(owner)) {
    // Confirmed browser output can keep using downloaded audio offline.
    // Cold reloads and online playback resolve the authenticated canonical output.
    if (browserOwner === owner && navigator.onLine === false) return;
    browserOwner = null;
    const restore = restoreGeneration;
    const shared = await getMusicSharedSession();
    if (generation !== lifecycleGeneration) return;
    if (shared.active_output.kind === 'browser' && restore === restoreGeneration) browserOwner = owner;
    if (shared.active_output.kind === 'sonos' && TICKET.test(shared.active_output.ticket_id)) ticket = shared.active_output.ticket_id;
  }
  if (!ticket) return;
  try { await controlMusicCast(ticket, 'stop'); }
  finally {
    if (generation === lifecycleGeneration) {
      restoreGeneration += 1;
      if (current?.ticket === ticket && (!owner || current.owner === owner)) replaceCurrent(null);
    }
  }
}
