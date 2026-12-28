import { useEffect, useState } from 'react';

import { requestJson } from '../../api';
import { musicStorageGeneration } from './musicOfflineStore';

// The server's compact overview is optional. Never decode an audio file on the UI thread.
export function musicWaveformPath(data?: { version: number; peaks: string }): string | null {
  if (data?.version !== 1 || typeof data.peaks !== 'string' || data.peaks.length !== 344) return null;
  const bytes = atob(data.peaks);
  if (bytes.length !== 256) return null;
  const barCount = 150;
  const waveformHeight = 38;
  let path = '';
  for (let bar = 0; bar < barCount; bar += 1) {
    const start = bar * bytes.length / barCount;
    const end = (bar + 1) * bytes.length / barCount;
    let energy = 0;
    let weight = 0;
    for (let source = Math.floor(start); source < Math.ceil(end); source += 1) {
      const overlap = Math.max(0, Math.min(end, source + 1) - Math.max(start, source));
      const peak = bytes.charCodeAt(source);
      energy += peak * peak * overlap;
      weight += overlap;
    }
    const height = Math.round(waveformHeight * Math.sqrt(energy / weight) / 255);
    path += `M${bar * 2 + 1} ${24 - height / 2}v${height}`;
  }
  return path;
}

export function useMusicWaveform(trackId?: string) {
  const generation = musicStorageGeneration();
  const [shape, setShape] = useState<{ generation: number; trackId: string; path: string } | null>(null);
  useEffect(() => {
    setShape(null);
    if (!trackId || !navigator.onLine) return;
    const controller = new AbortController();
    const { signal } = controller;
    void requestJson<{ version: number; peaks: string }>(`/api/music/tracks/${encodeURIComponent(trackId)}/waveform`,
      undefined, { signal, timeoutMs: 5000, background: true }).then((data) => {
      if (signal.aborted || generation !== musicStorageGeneration()) return;
      const path = musicWaveformPath(data);
      if (path) setShape({ generation, trackId, path });
    }).catch(() => { /* Older servers and missing analysis retain the standard slider. */ });
    return () => controller.abort();
  }, [generation, trackId]);
  return shape && shape.generation === generation && shape.trackId === trackId ? shape.path : null;
}
