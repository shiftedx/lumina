import { useEffect, useState } from 'react';

import { setFavorite } from '../../api';
import { Heart } from '../../luminaIcons';
import { applyMusicFavoriteMutation, beginMusicFavoriteMutation, currentMusicFavorite, isMusicFavoriteMutationCurrent } from './musicPlayerSession';
import type { MusicTrack } from './musicTypes';

export function TrackFavorite({ track }: { track: MusicTrack }) {
  const [favorite, setFavoriteState] = useState(Boolean(track.is_favorite));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setFavoriteState(Boolean(track.is_favorite));
    setError(null);
  }, [track.id, track.is_favorite]);

  const toggle = async () => {
    const next = !favorite;
    const mutation = beginMusicFavoriteMutation();
    setError(null);
    setPending(true);
    setFavoriteState(next);
    try {
      await setFavorite(track.id, next);
      if (!applyMusicFavoriteMutation(mutation, track.id, next)) {
        setFavoriteState(currentMusicFavorite(track.id) ?? Boolean(track.is_favorite));
      }
    } catch {
      if (isMusicFavoriteMutationCurrent(mutation)) {
        setFavoriteState(!next);
        setError('Favorite could not be updated. Try again.');
      } else {
        setFavoriteState(currentMusicFavorite(track.id) ?? Boolean(track.is_favorite));
      }
    } finally {
      setPending(false);
    }
  };

  const label = favorite ? `Remove ${track.title} from favorites` : `Add ${track.title} to favorites`;
  return <>
    <button aria-label={label} aria-pressed={favorite} className="g-icon-button" disabled={pending} onClick={() => void toggle()} title={label} type="button"><Heart aria-hidden="true" fill={favorite ? 'currentColor' : 'none'} /></button>
    {error ? <span className="sr-only" role="status">{error}</span> : null}
  </>;
}
