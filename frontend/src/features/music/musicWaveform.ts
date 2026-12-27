import { useEffect, useState } from 'react';

import { requestJson } from '../../api';
import { musicStorageGeneration } from './musicOfflineStore';

// The server's compact overview is optional. Never decode an audio file on the UI thread.
function peakPath(data?: { version: number; peaks: string }): string | null {
  if (data?.version !== 1 || typeof data.peaks !== 'string' || data.peaks.length !== 344) return null;
  const bytes = atob(data.peaks);
  if (bytes.length !== 256) return null;
  let path = '';
  for (let i = 0; i < bytes.length; i += 2) {
    const peak = Math.max(bytes.charCodeAt(i), bytes.charCodeAt(i + 1));
    const height = Math.max(1, Math.round(19 * Math.sqrt(peak / 255)));
    path += `M${i + 1} ${20 - height}v${2 * height}`;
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
      const path = peakPath(data);
      if (path) setShape({ generation, trackId, path });
    }).catch(() => { /* Older servers and missing analysis retain the standard slider. */ });
    return () => controller.abort();
  }, [generation, trackId]);
  return shape && shape.generation === generation && shape.trackId === trackId ? shape.path : null;
}
