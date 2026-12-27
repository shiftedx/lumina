import { useSyncExternalStore } from 'react';
import { controlMusicCast, getMusicCastStatus } from '../../api';
import {
  cancelCastRestore, lifecycleGeneration, invalidateCast, validSession, subscribe, handleMusicCastStatusError, musicCast,
  replaceCurrent, statusSession, type MusicCastSession,
} from './musicCastSession';

export * from './musicCastSession';

/** Keep the grant until local playback succeeds, but never start over a live speaker. */
export async function pauseMusicCastForReturn(owner: string, index: number): Promise<MusicCastSession> {
  const source = musicCast();
  const isCurrent = captureCastLifecycle();
  const stale = () => {
    const current = musicCast();
    return !isCurrent() || current?.owner !== owner || current.ticket !== source?.ticket || current.index !== index;
  };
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
  const confirmed = statusSession(musicCast() ?? source, status);
  if (stale() || !confirmed || confirmed.playing || (status.transport_state ?? status.state) !== 'PAUSED_PLAYBACK' || status.playing === true) {
    throw new Error('The speaker has not confirmed Pause. Retry before returning here.');
  }
  cancelCastRestore();
  replaceCurrent(confirmed, true);
  if (confirmed.index !== index) throw new Error('The speaker changed tracks. Check the track and try again.');
  return confirmed;
}

export const useMusicCast = (): MusicCastSession | null => useSyncExternalStore(subscribe, musicCast);

export function captureCastLifecycle(): () => boolean {
  const generation = lifecycleGeneration;
  return () => generation === lifecycleGeneration;
}

export function setMusicCast(value: MusicCastSession | null): void {
  invalidateCast();
  if (!value) return replaceCurrent(null);
  if (!validSession(value)) return;
  replaceCurrent(value);
}

export function updateMusicCastStatus(ticket: string, raw: unknown): void {
  const current = musicCast();
  if (!current || current.ticket !== ticket) return;
  cancelCastRestore();
  const confirmed = statusSession(current, raw);
  if (confirmed) replaceCurrent(confirmed, true);
  else replaceCurrent({ ...current, playing: false });
}

export async function sendMusicCastControl(source: MusicCastSession, action: 'volume' | 'seek' | 'play' | 'pause' | 'next' | 'previous', value?: number): Promise<void> {
  const current = captureCastLifecycle();
  await controlMusicCast(source.ticket, action, action === 'volume' && value !== undefined ? Math.round(value * 100) : value);
  const live = musicCast();
  if (!current() || live?.owner !== source.owner || live.ticket !== source.ticket) return;
  if (action === 'next' || action === 'previous') return;
  if (action === 'seek' && live.index !== source.index) return;
  const updated = action === 'volume' ? { ...live, volume: value }
    : action === 'seek' ? { ...live, position: value }
    : { ...live, playing: action === 'play' };
  if (validSession(updated)) replaceCurrent(updated);
}
