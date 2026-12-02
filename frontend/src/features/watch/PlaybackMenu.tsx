import { useId, useState, type ReactNode } from 'react';
import { PlayerSettingsMenu } from './PlayerSettingsMenu';

import { apiBaseUrl, ApiRequestError, type EnrichmentCapabilities, getEnrichmentJob, listSubtitleTracks, requestSubtitleJob, type SubtitleJobRequest } from '../../api';
import type { LuminaPlayerTrack } from '../../LuminaPlayer';
import { playbackFactsLabel } from '../../localPlayer';
import type { EnrichmentJob, LocalPlaybackOptions, PlaybackSessionRequest, SubtitleOrigin, SubtitleTrack, TitleVersion } from '../../types';
import { errorMessage } from '../../utils';
import type { PlaybackPrefs } from '../../workspace';
import { Button, Select, TextButton } from '../../ui';
import { useFetched, versionAvailable, versionLabel } from '../titles/titleModel';
import type { CaptionPrefs } from './captionPrefs';
import { CaptionStyleRows } from './CaptionStyleRows';
import { usePollJob } from './usePollJob';

const JOB_DONE: ReadonlySet<string> = new Set(['succeeded', 'failed', 'canceled', 'interrupted']);
const ORIGIN_LABELS: Record<SubtitleOrigin, string> = {
  embedded: 'In the file', sidecar: 'Subtitle file', caption: 'Source captions', generated: 'Generated from speech', synced: 'Synced to audio', translated: 'Translated',
};
const JOB_STATUS: Record<string, string> = {
  pending: 'Waiting to start…', queued: 'Waiting to start…', running: 'Working… this can take a few minutes.', succeeded: 'Done. The new subtitles are in the list.',
  canceled: 'Stopped before it finished.', interrupted: 'Stopped before it finished.',
};
/** Target languages offered for translation (ISO 639-1; the server validates against its ISO table). */
export const TRANSLATE_LANGUAGES: Array<[string, string]> = [
  ['en', 'English'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'], ['it', 'Italian'], ['pt', 'Portuguese'], ['nl', 'Dutch'],
  ['sv', 'Swedish'], ['pl', 'Polish'], ['ru', 'Russian'], ['ja', 'Japanese'], ['ko', 'Korean'], ['zh', 'Chinese'],
];

const NO_TRACKS: SubtitleTrack[] = [];
const TURNED_OFF = 'Turned off by the vault owner.';

/** The item's subtitle tracks; `reload` after a job adds one. An unavailable list (404, offline) means none. */
export function useSubtitleTracks(itemId: string | null, exact = false) {
  const [revision, setRevision] = useState(0);
  const key = itemId && exact ? `${itemId}?exact` : itemId;
  const tracks = useFetched(key, () => exact ? listSubtitleTracks(itemId as string, true) : listSubtitleTracks(itemId as string), revision);
  return { tracks: tracks.data ?? NO_TRACKS, reload: () => setRevision((value) => value + 1) };
}

/** Text tracks become <track> elements; image tracks are burned in by the session instead. */
export function subtitleTrackSources(tracks: SubtitleTrack[]): LuminaPlayerTrack[] {
  return tracks.filter((track) => track.format === 'text' && track.url).map((track) => ({ id: track.id, label: track.label, language: track.language ?? null, src: `${apiBaseUrl}${track.url}` }));
}

function PlaybackSection({ title, value, group, children }: { title: string; value?: string; group?: string; children: ReactNode }) {
  return <details className="playback-section" name={group}>
    <summary><span>{title}</span>{value ? <small title={value}>{value}</small> : null}</summary>
    {children}
  </details>;
}

/** Drives LocalLibraryPlayer `request`: it restarts where the member is, only when a session is needed. */
export function PlaybackMenu({ itemId, options, versions, currentVersionId, tracks, subtitle, onSubtitle, request, onRequestChange, onVersionChange, prefs, onPrefs, capabilities, onTracksChanged, captions, onCaptionsChange }: {
  itemId: string | null;
  options: LocalPlaybackOptions | null;
  versions: TitleVersion[];
  currentVersionId: string;
  tracks: SubtitleTrack[];
  subtitle: string | null;
  onSubtitle: (track: SubtitleTrack | null) => void;
  request: PlaybackSessionRequest;
  onRequestChange: (next: PlaybackSessionRequest) => void;
  onVersionChange: (itemId: string) => void;
  prefs: PlaybackPrefs;
  onPrefs: (patch: Partial<PlaybackPrefs>) => void;
  capabilities: EnrichmentCapabilities | null;
  onTracksChanged: () => void;
  captions?: CaptionPrefs;
  onCaptionsChange?: (next: CaptionPrefs) => void;
}) {
  const [styling, setStyling] = useState(false);
  const [job, setJob] = useState<EnrichmentJob | null>(null);
  const [jobError, setJobError] = useState<string | null>(null);
  const [language, setLanguage] = useState('en');
  const id = `playback-menu-${useId().replace(/:/g, '')}`;
  usePollJob(job && !JOB_DONE.has(job.state) ? job.id : null, getEnrichmentJob, JOB_DONE, (next) => {
    setJob(next);
    if (next.state === 'succeeded') onTracksChanged();
  });

  const selected = tracks.find((track) => track.id === subtitle) ?? null;
  const textTrack = selected?.format === 'text' ? selected : null;
  const busy = job !== null && !JOB_DONE.has(job.state);
  const off = (feature: string) => capabilities?.disabled_features?.includes(feature);
  const reasons = {
    generate: off('subtitles_from_speech') ? TURNED_OFF : capabilities?.asr ? null : 'Needs speech recognition. Ask an admin to turn this on.',
    sync: off('sync') ? TURNED_OFF : textTrack ? null : 'Choose a subtitle track to sync it.',
    translate: off('translate') ? TURNED_OFF : !capabilities?.ai_summaries ? 'Needs the assistant server. Ask an admin to turn this on.' : textTrack ? null : 'Choose a subtitle track to translate it.',
  };
  const sourceHeight = options?.facts?.height ?? null;
  // A transient bitrate decision may have hidden the source height from the normal rung list. Keep Auto available,
  // but make Original a real member choice so the player can re-probe without that advisory cap.
  const offersOriginal = sourceHeight !== null && (options?.reason?.includes('ContainerBitrateExceedsLimit') || request.max_height === sourceHeight);
  const quality = [
    { value: null as number | null, label: options?.mode === 'direct' && !offersOriginal ? 'Original' : 'Auto' },
    ...(offersOriginal ? [{ value: sourceHeight, label: 'Original' }] : []),
    ...(options?.quality_heights ?? []).filter((height) => height !== sourceHeight).map((height) => ({ value: height as number | null, label: `${height}p` })),
  ];
  const audio = options?.audio_tracks ?? [];
  const defaultAudio = audio.find((entry) => entry.default)?.index ?? audio[0]?.index ?? null;
  const selectedAudio = audio.find((entry) => entry.index === (request.audio_index ?? defaultAudio));
  const selectedVersion = versions.find((version) => version.item_id === currentVersionId);
  const playbackFacts = playbackFactsLabel(options);

  async function start(request: SubtitleJobRequest) {
    if (!itemId) return;
    setJobError(null);
    try {
      setJob(await requestSubtitleJob(itemId, request));
    } catch (failure) {
      const conflict = failure instanceof ApiRequestError && failure.status === 409;
      setJobError(conflict && failure.message === 'ai_feature_disabled' ? TURNED_OFF : conflict ? 'This needs a server the vault owner has not set up yet.' : errorMessage(failure, 'Lumina could not start that.'));
    }
  }
  const action = (key: keyof typeof reasons, label: string, request: SubtitleJobRequest | null) => (
    <>
      <Button aria-describedby={reasons[key] ? `${id}-${key}` : undefined} disabled={Boolean(reasons[key]) || busy || !itemId || !request} onClick={() => { if (request) void start(request); }} variant="secondary">{label}</Button>
      {reasons[key] ? <p className="playback-menu-reason" id={`${id}-${key}`}>{reasons[key]}</p> : null}
    </>
  );

  return (
    <PlayerSettingsMenu onClose={() => setStyling(false)}>
      {styling && captions && onCaptionsChange ? (
        <>
          <div className="playback-menu-actions"><p className="g-label">Caption style</p></div>
          <CaptionStyleRows onChange={onCaptionsChange} value={captions} />
          <TextButton onClick={() => setStyling(false)}>Back</TextButton>
        </>
      ) : <>
      {playbackFacts ? <div className="playback-menu-actions"><p className="playback-menu-status">Playing: {playbackFacts}</p></div> : null}
      {audio.length > 1 ? (
        <PlaybackSection group={id} title="Audio" value={selectedAudio?.label}>
          <fieldset aria-label="Audio tracks">
            {audio.map((entry) => <label key={entry.index}><input checked={selectedAudio?.index === entry.index} name={`${id}-audio`} onChange={() => onRequestChange({ ...request, audio_index: entry.index })} type="radio" /> <span>{entry.label}</span></label>)}
          </fieldset>
        </PlaybackSection>
      ) : null}
      <PlaybackSection group={id} title="Subtitles" value={selected?.label ?? 'Off'}>
        <fieldset aria-label="Subtitle tracks">
          <label><input checked={subtitle === null} name={`${id}-subtitles`} onChange={() => onSubtitle(null)} type="radio" /> <span>Off</span></label>
          {tracks.map((track) => <label key={track.id}><input checked={subtitle === track.id} name={`${id}-subtitles`} onChange={() => onSubtitle(track)} type="radio" /> <span>{track.label}{track.format === 'image' && !/burned in/i.test(track.label) ? ' · Burned in' : ''}{track.origin !== 'embedded' ? <small>{ORIGIN_LABELS[track.origin]}</small> : null}</span></label>)}
        </fieldset>
        {captions && onCaptionsChange ? <TextButton onClick={() => setStyling(true)}>Caption style…</TextButton> : null}
        <PlaybackSection title="Subtitle tools">
          <div className="playback-menu-actions">
            {action('generate', 'Generate subtitles', { kind: 'generate' })}
            {action('sync', 'Sync to audio', textTrack ? { kind: 'sync', trackId: textTrack.id } : null)}
            <div className="playback-menu-translate"><span>Translate to</span>
              <Select aria-label="Translate to" disabled={Boolean(reasons.translate)} onChange={(event) => setLanguage(event.target.value)} value={language}>{TRANSLATE_LANGUAGES.map(([code, name]) => <option key={code} value={code}>{name}</option>)}</Select>
            </div>
            {action('translate', 'Translate', textTrack ? { kind: 'translate', trackId: textTrack.id, targetLanguage: language } : null)}
            {job ? <p aria-live="polite" className="playback-menu-status" role="status">{job.state === 'failed' ? job.error || 'That did not work.' : JOB_STATUS[job.state] ?? job.state}</p> : null}
            {jobError ? <p className="playback-menu-status" role="alert">{jobError}</p> : null}
          </div>
        </PlaybackSection>
      </PlaybackSection>
      {quality.length > 1 ? (
        <PlaybackSection group={id} title="Quality" value={quality.find((entry) => entry.value === (request.max_height ?? null))?.label}>
          <fieldset aria-label="Quality options">
            {quality.map((entry) => <label key={entry.label}><input checked={(request.max_height ?? null) === entry.value} name={`${id}-quality`} onChange={() => onRequestChange({ ...request, max_height: entry.value })} type="radio" /> <span>{entry.label}</span></label>)}
          </fieldset>
        </PlaybackSection>
      ) : null}
      {versions.length > 1 ? (
        <PlaybackSection group={id} title="Version" value={selectedVersion ? versionLabel(selectedVersion) : `${versions.length} files`}>
          <fieldset aria-label="Available versions">
            {versions.map((version) => <label key={version.item_id}><input checked={selectedVersion?.item_id === version.item_id} disabled={!versionAvailable(version)} name={`${id}-version`} onChange={() => onVersionChange(version.item_id)} type="radio" /> <span>{versionLabel(version)}</span></label>)}
          </fieldset>
        </PlaybackSection>
      ) : null}
      <PlaybackSection group={id} title="Sound and skipping">
        <fieldset aria-label="Sound and skipping">
          <label><input checked={prefs.normalizeLoudness} onChange={(event) => onPrefs({ normalizeLoudness: event.currentTarget.checked })} type="checkbox" /> Even out loudness</label>
          <label><input checked={prefs.profanity.enabled} onChange={(event) => onPrefs({ profanity: { ...prefs.profanity, enabled: event.currentTarget.checked } })} type="checkbox" /> Mute strong language<small>Web player only · may miss a word</small></label>
          <label><input checked={prefs.autoSkip.intro} onChange={(event) => onPrefs({ autoSkip: { ...prefs.autoSkip, intro: event.currentTarget.checked } })} type="checkbox" /> Skip intros automatically</label>
        </fieldset>
      </PlaybackSection>
      </>}
    </PlayerSettingsMenu>
  );
}
