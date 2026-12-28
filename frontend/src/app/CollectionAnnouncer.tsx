import { useEffect, useRef, useState } from 'react';
import type { CollectionLoadState } from '../workspace';

export function collectionLoadAnnouncement(label: string, state: CollectionLoadState, retrying = false): string {
  if (retrying) return `Retrying ${label}.`;
  switch (state) {
    case 'loading': return `Loading ${label}.`;
    case 'empty': return `${label} loaded with no items.`;
    case 'ready': return `${label} loaded.`;
    case 'stale': return `${label} is showing last-known data while recovery is available.`;
    case 'offline': return `${label} is offline. A retry is available.`;
    case 'failed': return `${label} failed to load. A recovery action is available.`;
  }
}

export function CollectionAnnouncer({ libraryState, libraryRetrying, jobsState, jobsRetrying }: {
  libraryState: CollectionLoadState;
  libraryRetrying: boolean;
  jobsState: CollectionLoadState;
  jobsRetrying: boolean;
}) {
  const [announcement, setAnnouncement] = useState('');
  const previousRef = useRef<{ library: string; jobs: string } | null>(null);
  useEffect(() => {
    const next = {
      library: collectionLoadAnnouncement('Library', libraryState, libraryRetrying),
      jobs: collectionLoadAnnouncement('Downloads', jobsState, jobsRetrying),
    };
    const previous = previousRef.current;
    previousRef.current = next;
    const changes = previous
      ? [previous.library !== next.library ? next.library : null, previous.jobs !== next.jobs ? next.jobs : null].filter(Boolean)
      : [next.library, next.jobs];
    if (changes.length) setAnnouncement(changes.join(' '));
  }, [jobsRetrying, jobsState, libraryRetrying, libraryState]);
  return <div aria-atomic="true" aria-live="polite" className="sr-only" role="status">{announcement}</div>;
}
