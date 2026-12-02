import { useId, useState } from 'react';
import { Play } from '../../luminaIcons';

import { ApiRequestError, getPlaybackTracks, getTitle } from '../../api';
import type { TitleSummary } from '../../types';
import { Button, Dialog } from '../../ui';
import { episodeCode, formatRuntime, primaryAction, useFetched, versionAvailable, versionLabel } from '../titles/titleModel';

function trackLabel({ label, language }: { label: string; language?: string | null }): string {
  if (!language || language === 'und') return label === 'Unknown' ? 'Language unknown' : `${label} · Language unknown`;
  let name = language;
  try { name = new Intl.DisplayNames(['en'], { type: 'language' }).of(language) ?? language; }
  catch { /* An unrecognized source tag can still be displayed. */ }
  return label.toLowerCase().includes(name.toLowerCase()) ? label : `${label} · ${name}`;
}

function TrackList({ label, tracks, complete }: {
  label: string;
  tracks: { id: string | number; label: string; language?: string | null }[];
  complete: boolean;
}) {
  return (
    <div>
      <dt className="g-label">{label}</dt>
      <dd>
        {tracks.length ? <ul>{tracks.map((track) => <li key={track.id}>{trackLabel(track)}</li>)}</ul> : null}
        {!complete ? <p>{tracks.length ? 'Other tracks may be available.' : 'Availability unknown.'}</p> : null}
        {complete && !tracks.length ? <p>None available.</p> : null}
      </dd>
    </div>
  );
}

export function EpisodeDetails({ episode, onClose, onPlay }: {
  episode: TitleSummary;
  onClose: () => void;
  onPlay: (itemId: string, startSeconds?: number) => void;
}) {
  const versionGroup = useId();
  const [versionId, setVersionId] = useState<string | null>(null);
  const detail = useFetched(episode.id, () => getTitle(episode.id));
  const versions = detail.data?.versions ?? [];
  const action = detail.data ? primaryAction(detail.data, versionId) : null;
  const version = versions.find((entry) => entry.item_id === action?.itemId);
  // The track lookup only follows a version in this episode's freshly authorized detail.
  const trackItemId = version && versionAvailable(version) ? version.item_id : null;
  const tracks = useFetched(trackItemId, (signal) => getPlaybackTracks(trackItemId!, signal));
  // Playback can recover a stale item to a different cut, so wait for the exact-file lookup.
  const trackUnavailable = tracks.error instanceof ApiRequestError && tracks.error.status === 404;
  const playableItemId = !action?.reason && !tracks.loading && !trackUnavailable ? trackItemId : null;
  const shown = detail.data ?? episode;
  const runtime = version?.duration_seconds ?? shown.runtime_seconds;
  const description = [episodeCode(shown), formatRuntime(runtime) ?? (runtime ? `${runtime} sec` : null)].filter(Boolean).join(' · ');

  function play() {
    if (!playableItemId || !detail.data) return;
    const { played, position_seconds, resume_item_id } = detail.data.user_data;
    const start = !played && position_seconds > 0 && resume_item_id === playableItemId ? position_seconds : undefined;
    onClose();
    onPlay(playableItemId, start);
  }

  return (
    <Dialog
      className="t-episode-details"
      description={description}
      footer={action ? <Button disabled={!playableItemId} icon={<Play fill="currentColor" />} onClick={play} variant="primary">{action.label}</Button> : null}
      onClose={onClose}
      open
      size="sheet"
      title={shown.name}
    >
      {detail.loading ? <p role="status">Loading episode details…</p> : null}
      {detail.error ? <p role="alert">Episode details are unavailable.</p> : null}
      {detail.error && episode.overview ? <p>{episode.overview}</p> : null}
      {detail.data ? (
        <>
          <p>{shown.overview || 'No synopsis available.'}</p>
          {versions.length > 1 ? (
            <fieldset className="t-versions">
              <legend className="g-label">Version</legend>
              {versions.map((entry) => (
                <label key={entry.item_id}>
                  <input checked={version?.item_id === entry.item_id} disabled={!versionAvailable(entry)} name={versionGroup} onChange={() => setVersionId(entry.item_id)} type="radio" />
                  <span>{versionLabel(entry)}</span>
                </label>
              ))}
            </fieldset>
          ) : version ? <p><span className="g-label">Version</span> {versionLabel(version)}</p> : null}
          {action?.reason ? <p>{action.reason}</p> : null}
          {trackUnavailable ? <p role="alert">This version is no longer available.</p> : null}
          {tracks.loading ? <p role="status">Checking audio and subtitles…</p> : null}
          {!tracks.loading && !trackUnavailable ? (
            <dl className="t-episode-tracks">
              <TrackList complete={tracks.data?.embedded_tracks_known ?? false} label="Audio" tracks={tracks.data?.audio_tracks.map((track) => ({ ...track, id: track.index })) ?? []} />
              <TrackList complete={tracks.data?.embedded_tracks_known ?? false} label="Subtitles" tracks={tracks.data?.subtitle_tracks ?? []} />
            </dl>
          ) : null}
        </>
      ) : null}
    </Dialog>
  );
}
