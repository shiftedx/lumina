import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('hls.js', () => import('./test/fakeHls'));
const api = vi.hoisted(() => ({ getLocalPlaybackOptions: vi.fn(), startLocalPlaybackSession: vi.fn(), stopDirectPlayback: vi.fn(() => Promise.resolve(undefined)), stopLocalPlaybackSession: vi.fn() }));
vi.mock('./api', async (importOriginal) => ({ ...(await importOriginal<typeof import('./api')>()), ...api }));
const prefetch = vi.hoisted(() => ({ adoptSpeculativeStart: vi.fn(), holdConversion: vi.fn(() => vi.fn()), initialPlaybackBandwidthBps: vi.fn<() => number | undefined>(), takePrefetchedOptions: vi.fn() }));
vi.mock('./playbackPrefetch', () => prefetch);

const { LocalLibraryPlayer } = await import('./localPlayer');
const { ApiRequestError } = await import('./api');
const { MiniPlayer } = await import('./features/watch/MiniPlayer');
const { hlsCalls, resetHlsCalls } = await import('./test/fakeHls');

const direct = { mode: 'direct', reason: null, facts: { container: 'webm', video_codec: 'vp9', audio_codec: 'opus', width: 1920, height: 1080, duration: 1320 }, audio_tracks: [], quality_heights: [720, 480], loudness_gain_db: -3.5 };
const tracks = [{ id: 's:0', label: 'English', src: '/api/library/i1/subtitle-tracks/s:0.vtt' }];

afterEach(() => { vi.resetAllMocks(); resetHlsCalls(); });

describe('LocalLibraryPlayer tracks and probe', () => {
  it.each(['HDR10', 'SDR'])('reports the session\'s actual %s range after a negotiated conversion', async (range) => {
    api.getLocalPlaybackOptions.mockResolvedValue({ ...direct, mode: 'transcode', video_codec: 'hevc', video_range: 'HDR10' });
    api.startLocalPlaybackSession.mockResolvedValue({ session_id: 'hdr', mode: 'transcode', playback_url: '/api/playback-sessions/hdr/index.m3u8', start: 0, kind: 'video_hw', video_codec: 'hevc', video_range: range });
    api.stopLocalPlaybackSession.mockResolvedValue(undefined);
    render(<LocalLibraryPlayer itemId="i1" kind="video" poster={null} title="Film" />);
    await waitFor(() => expect(hlsCalls.sources).toHaveLength(1));
    const player = screen.getByRole('region', { name: 'Film player' });
    expect(player.textContent).toContain('Transcoded to HEVC');
    expect(player.textContent?.includes(' · HDR10')).toBe(range === 'HDR10');
  });

  it('offers a lower rendition than the actual automatic stream after repeated stalls', async () => {
    prefetch.initialPlaybackBandwidthBps.mockReturnValue(2_000_000);
    api.getLocalPlaybackOptions.mockResolvedValue({ ...direct, mode: 'transcode', reason: 'ContainerBitrateExceedsLimit', quality_heights: [720, 480, 360] });
    api.startLocalPlaybackSession.mockResolvedValue({ session_id: 'automatic-low', mode: 'transcode', playback_url: '/api/playback-sessions/automatic-low/index.m3u8', start: 0 });
    api.stopLocalPlaybackSession.mockResolvedValue(undefined);
    const onRequestChange = vi.fn();
    render(<LocalLibraryPlayer itemId="i1" kind="video" poster={null} request={{}} onRequestChange={onRequestChange} title="Film" />);
    await waitFor(() => expect(hlsCalls.sources).toHaveLength(1));
    const media = screen.getByLabelText('Film video');
    fireEvent.waiting(media);
    fireEvent.waiting(media);
    fireEvent.waiting(media);
    expect(screen.queryByRole('button', { name: /Switch to/ })).toBeNull();
    Object.defineProperty(media, 'videoHeight', { configurable: true, value: 480 });
    fireEvent.loadedMetadata(media);
    fireEvent.waiting(media);
    fireEvent.waiting(media);
    fireEvent.waiting(media);
    const lower = await screen.findByRole('button', { name: 'Switch to 360p' });
    fireEvent.click(lower);
    expect(onRequestChange).toHaveBeenCalledWith({ max_height: 360 });
  });

  it('does not send a low-bandwidth hint when the member already chose a quality', async () => {
    prefetch.initialPlaybackBandwidthBps.mockReturnValue(2_000_000);
    api.getLocalPlaybackOptions.mockResolvedValue(direct);
    api.startLocalPlaybackSession.mockResolvedValue({ session_id: 'low', mode: 'transcode', playback_url: '/api/playback-sessions/low/index.m3u8', start: 0 });
    api.stopLocalPlaybackSession.mockResolvedValue(undefined);

    render(<LocalLibraryPlayer itemId="i1" kind="video" poster={null} request={{ max_height: 720 }} title="Film" />);
    await waitFor(() => expect(api.getLocalPlaybackOptions).toHaveBeenCalledWith('i1'));
    await waitFor(() => expect(api.startLocalPlaybackSession).toHaveBeenCalledWith('i1', 0, { max_height: 720 }));
  });

  it('re-probes without the advisory cap when a member switches from automatic playback to Original', async () => {
    prefetch.initialPlaybackBandwidthBps.mockReturnValue(2_000_000);
    api.getLocalPlaybackOptions
      .mockResolvedValueOnce({ ...direct, mode: 'transcode', reason: 'ContainerBitrateExceedsLimit' })
      .mockResolvedValueOnce(direct);
    api.startLocalPlaybackSession.mockResolvedValue({ session_id: 'automatic', mode: 'transcode', playback_url: '/api/playback-sessions/automatic/index.m3u8', start: 0 });
    api.stopLocalPlaybackSession.mockResolvedValue(undefined);
    const props = { itemId: 'i1', kind: 'video' as const, poster: null, title: 'Film' };
    const view = render(<LocalLibraryPlayer {...props} request={{}} />);

    await waitFor(() => expect(api.startLocalPlaybackSession).toHaveBeenCalledWith('i1', 0, undefined, 2_000_000));
    await waitFor(() => expect(hlsCalls.sources).toHaveLength(1));
    const converted = screen.getByLabelText('Film video') as HTMLVideoElement;
    let at = 37;
    const seek = vi.fn((value: number) => { at = value; });
    Object.defineProperties(converted, {
      currentTime: { configurable: true, get: () => at, set: seek },
      paused: { configurable: true, value: true },
    });
    view.rerender(<LocalLibraryPlayer {...props} request={{ max_height: 1080 }} />);
    await waitFor(() => expect(api.getLocalPlaybackOptions).toHaveBeenLastCalledWith('i1'));
    const directMedia = await waitFor(() => {
      const media = screen.getByLabelText('Film video') as HTMLVideoElement;
      expect(media.getAttribute('src')).toBe('/api/library/i1/media');
      return media;
    });
    let directAt = 0;
    const directSeek = vi.fn((value: number) => { directAt = value; });
    Object.defineProperty(directMedia, 'currentTime', { configurable: true, get: () => directAt, set: directSeek });
    fireEvent.loadedMetadata(directMedia);
    expect(directSeek).toHaveBeenCalledWith(37);
    expect(api.startLocalPlaybackSession).toHaveBeenCalledTimes(1);
  });

  it('reports the probe and keeps subtitle tracks through direct play and a converted session', async () => {
    api.getLocalPlaybackOptions.mockResolvedValue(direct);
    api.startLocalPlaybackSession.mockResolvedValue({ session_id: 's1', mode: 'transcode', playback_url: '/api/playback-sessions/s1/index.m3u8', start: 0 });
    api.stopLocalPlaybackSession.mockResolvedValue(undefined);
    const onOptions = vi.fn();
    const props = { itemId: 'i1', kind: 'video' as const, poster: null, title: 'Film', onOptions, tracks };
    const { rerender } = render(<LocalLibraryPlayer {...props} request={{}} />);
    await waitFor(() => expect(onOptions).toHaveBeenCalledWith(direct, 'i1', undefined));
    expect(screen.getByLabelText('Film video').querySelector('track')?.id).toBe('s:0');
    rerender(<LocalLibraryPlayer {...props} request={{ max_height: 720 }} />);
    await waitFor(() => expect(hlsCalls.sources).toHaveLength(1));
    expect(hlsCalls.attached[0]).toMatchObject({ media: screen.getByLabelText('Film video') });
    expect(hlsCalls.configs[0]).toMatchObject({ renderTextTracksNatively: false });
    expect(screen.getByLabelText('Film video').querySelector('track')?.id).toBe('s:0');
  });

  it('keeps a paused direct stream paused when a quality choice starts HLS', async () => {
    api.getLocalPlaybackOptions.mockResolvedValue(direct);
    api.startLocalPlaybackSession.mockResolvedValue({ session_id: 's1', mode: 'transcode', playback_url: '/api/playback-sessions/s1/index.m3u8', start: 0 });
    api.stopLocalPlaybackSession.mockResolvedValue(undefined);
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const props = { itemId: 'i1', kind: 'video' as const, poster: null, title: 'Film' };
    const view = render(<LocalLibraryPlayer {...props} request={{}} />);
    const directMedia = await waitFor(() => {
      const media = screen.getByLabelText('Film video') as HTMLVideoElement;
      expect(media.getAttribute('src')).toBe('/api/library/i1/media');
      return media;
    });
    Object.defineProperty(directMedia, 'currentTime', { configurable: true, value: 0, writable: true });

    view.rerender(<LocalLibraryPlayer {...props} request={{ max_height: 720 }} />);
    await waitFor(() => expect(hlsCalls.sources).toHaveLength(1));
    const convertedMedia = screen.getByLabelText('Film video') as HTMLVideoElement;
    expect(convertedMedia.autoplay).toBe(false);
    Object.defineProperty(convertedMedia, 'buffered', { configurable: true, value: { length: 1, start: () => 0.106, end: () => 4 } });
    hlsCalls.firstFragmentBuffered[0]();
    expect(play).not.toHaveBeenCalled();
    play.mockRestore();
  });

  it('resumes a playing direct stream when a quality choice starts HLS', async () => {
    api.getLocalPlaybackOptions.mockResolvedValue(direct);
    api.startLocalPlaybackSession.mockResolvedValue({ session_id: 's1', mode: 'transcode', playback_url: '/api/playback-sessions/s1/index.m3u8', start: 30 });
    api.stopLocalPlaybackSession.mockResolvedValue(undefined);
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const props = { itemId: 'i1', kind: 'video' as const, poster: null, title: 'Film' };
    const view = render(<LocalLibraryPlayer {...props} request={{}} />);
    const directMedia = await waitFor(() => {
      const media = screen.getByLabelText('Film video') as HTMLVideoElement;
      expect(media.getAttribute('src')).toBe('/api/library/i1/media');
      return media;
    });
    Object.defineProperties(directMedia, {
      currentTime: { configurable: true, value: 30, writable: true },
      paused: { configurable: true, value: false },
    });

    view.rerender(<LocalLibraryPlayer {...props} request={{ max_height: 720 }} />);
    await waitFor(() => expect(hlsCalls.sources).toHaveLength(1));
    const convertedMedia = screen.getByLabelText('Film video') as HTMLVideoElement;
    expect(convertedMedia.autoplay).toBe(true);
    hlsCalls.manifestParsed[0]();
    expect(play).toHaveBeenCalledTimes(1);
    play.mockRestore();
  });

  it('honors Play pressed while a quality restart is still preparing', async () => {
    api.getLocalPlaybackOptions.mockResolvedValue(direct);
    let resolveSession!: (session: { session_id: string; mode: string; playback_url: string; start: number }) => void;
    api.startLocalPlaybackSession.mockReturnValue(new Promise((resolve) => { resolveSession = resolve; }));
    api.stopLocalPlaybackSession.mockResolvedValue(undefined);
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const props = { itemId: 'i1', kind: 'video' as const, poster: null, title: 'Film' };
    const view = render(<div className="watch-surface"><LocalLibraryPlayer {...props} request={{}} /><MiniPlayer onClose={vi.fn()} onExpand={vi.fn()} title="Film" /></div>);
    await waitFor(() => expect(screen.getByLabelText('Film video').getAttribute('src')).toBe('/api/library/i1/media'));

    view.rerender(<div className="watch-surface"><LocalLibraryPlayer {...props} request={{ max_height: 720 }} /><MiniPlayer onClose={vi.fn()} onExpand={vi.fn()} title="Film" /></div>);
    await waitFor(() => expect(api.startLocalPlaybackSession).toHaveBeenCalled());
    fireEvent.click(within(screen.getByRole('region', { name: 'Mini player: Film' })).getByRole('button', { name: 'Play' }));
    expect(play).toHaveBeenCalledTimes(1);

    resolveSession({ session_id: 's1', mode: 'transcode', playback_url: '/api/playback-sessions/s1/index.m3u8', start: 0 });
    await waitFor(() => expect(hlsCalls.sources).toHaveLength(1));
    expect((screen.getByLabelText('Film video') as HTMLVideoElement).autoplay).toBe(true);
    play.mockRestore();
  });

  it('honors Pause pressed in the mini player while a quality restart is still preparing', async () => {
    api.getLocalPlaybackOptions.mockResolvedValue(direct);
    let resolveSession!: (session: { session_id: string; mode: string; playback_url: string; start: number }) => void;
    api.startLocalPlaybackSession.mockReturnValue(new Promise((resolve) => { resolveSession = resolve; }));
    api.stopLocalPlaybackSession.mockResolvedValue(undefined);
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    const props = { itemId: 'i1', kind: 'video' as const, poster: null, title: 'Film' };
    const view = render(<div className="watch-surface"><LocalLibraryPlayer {...props} request={{}} /><MiniPlayer onClose={vi.fn()} onExpand={vi.fn()} title="Film" /></div>);
    const media = await waitFor(() => {
      const element = screen.getByLabelText('Film video') as HTMLVideoElement;
      expect(element.getAttribute('src')).toBe('/api/library/i1/media');
      return element;
    });
    Object.defineProperties(media, {
      currentTime: { configurable: true, value: 30, writable: true },
      paused: { configurable: true, value: false },
    });
    fireEvent.play(media);

    view.rerender(<div className="watch-surface"><LocalLibraryPlayer {...props} request={{ max_height: 720 }} /><MiniPlayer onClose={vi.fn()} onExpand={vi.fn()} title="Film" /></div>);
    await waitFor(() => expect(api.startLocalPlaybackSession).toHaveBeenCalled());
    fireEvent.click(within(screen.getByRole('region', { name: 'Mini player: Film' })).getByRole('button', { name: 'Pause' }));
    expect(pause).toHaveBeenCalledTimes(1);

    resolveSession({ session_id: 's1', mode: 'transcode', playback_url: '/api/playback-sessions/s1/index.m3u8', start: 30 });
    await waitFor(() => expect(hlsCalls.sources).toHaveLength(1));
    expect((screen.getByLabelText('Film video') as HTMLVideoElement).autoplay).toBe(false);
    pause.mockRestore();
  });

  it('reports null when the probe is unreachable and still plays the file', async () => {
    api.getLocalPlaybackOptions.mockRejectedValue(new Error('offline'));
    const onOptions = vi.fn();
    render(<LocalLibraryPlayer itemId="i2" kind="video" onOptions={onOptions} poster={null} title="Clip" />);
    await waitFor(() => expect(onOptions).toHaveBeenCalledWith(null, 'i2', undefined, true));
    expect((screen.getByLabelText('Clip video') as HTMLVideoElement).getAttribute('src')).toBe('/api/library/i2/media');
  });

  it('still tries direct play when an older server has no playback-options endpoint', async () => {
    api.getLocalPlaybackOptions.mockRejectedValue(new ApiRequestError('Not Found', 404));

    render(<LocalLibraryPlayer itemId="legacy" kind="video" poster={null} title="Clip" />);

    await waitFor(() => expect((screen.getByLabelText('Clip video') as HTMLVideoElement).getAttribute('src')).toBe('/api/library/legacy/media'));
    expect(screen.queryByRole('button', { name: 'Refresh stream' })).toBeNull();
  });

  it('reports a missing file instead of trying direct play, then re-probes the same start and choices', async () => {
    api.getLocalPlaybackOptions
      .mockRejectedValueOnce(new ApiRequestError('Media file is not available.', 404))
      .mockResolvedValueOnce({ ...direct, mode: 'transcode' });
    api.startLocalPlaybackSession.mockResolvedValue({ session_id: 'recovered', mode: 'transcode', playback_url: '/api/playback-sessions/recovered/index.m3u8', start: 42 });
    api.stopLocalPlaybackSession.mockResolvedValue(undefined);

    const onOptions = vi.fn();
    render(<LocalLibraryPlayer itemId="missing" kind="video" onOptions={onOptions} poster={null} request={{ max_height: 720 }} startAt={42} title="Clip" />);

    expect(await screen.findByText('This file is no longer available. Refresh the stream to check the current library item.')).toBeTruthy();
    expect(onOptions).toHaveBeenCalledWith(null, 'missing', undefined, false);
    expect(screen.queryByText('Media file is not available.')).toBeNull();
    expect(screen.queryByLabelText('Clip video')).toBeNull();
    expect(document.body.innerHTML).not.toContain('/api/library/missing/media');

    fireEvent.click(screen.getByRole('button', { name: 'Refresh stream' }));

    await waitFor(() => expect(api.getLocalPlaybackOptions).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(api.startLocalPlaybackSession).toHaveBeenCalledWith('missing', 42, { max_height: 720 }));
    await waitFor(() => expect(hlsCalls.sources).toEqual([expect.stringContaining('/recovered/index.m3u8')]));
  });

  it('recovers a disappeared converted source at the retained seek and choice without resuming paused playback', async () => {
    api.getLocalPlaybackOptions.mockResolvedValue({ ...direct, mode: 'transcode', resolved_item_id: 'replacement' });
    api.startLocalPlaybackSession
      .mockResolvedValueOnce({ session_id: 'first', mode: 'transcode', playback_url: '/api/playback-sessions/first/index.m3u8', start: 0 })
      .mockRejectedValueOnce(new ApiRequestError('private server detail', 404))
      .mockResolvedValueOnce({ session_id: 'recovered', mode: 'transcode', playback_url: '/api/playback-sessions/recovered/index.m3u8', start: 90 });
    api.stopLocalPlaybackSession.mockResolvedValue(undefined);

    render(<LocalLibraryPlayer itemId="changed" kind="video" poster={null} request={{ max_height: 720 }} title="Film" />);
    const media = await waitFor(() => {
      expect(hlsCalls.sources).toEqual([expect.stringContaining('/first/index.m3u8')]);
      return screen.getByLabelText('Film video') as HTMLVideoElement;
    });
    Object.defineProperties(media, {
      currentTime: { configurable: true, value: 90, writable: true },
      paused: { configurable: true, value: true },
    });

    fireEvent.seeking(media);
    expect(await screen.findByText('This file is no longer available. Refresh the stream to check the current library item.')).toBeTruthy();
    expect(screen.queryByText('private server detail')).toBeNull();
    expect(api.startLocalPlaybackSession).toHaveBeenNthCalledWith(2, 'replacement', 90, { max_height: 720 }, undefined, true);

    fireEvent.click(screen.getByRole('button', { name: 'Refresh stream' }));

    await waitFor(() => expect(api.getLocalPlaybackOptions).toHaveBeenCalledTimes(2));
    expect(api.getLocalPlaybackOptions).toHaveBeenLastCalledWith('replacement', undefined, true);
    await waitFor(() => expect(api.startLocalPlaybackSession).toHaveBeenNthCalledWith(3, 'replacement', 90, { max_height: 720 }, undefined, true));
    await waitFor(() => expect(hlsCalls.sources.at(-1)).toContain('/recovered/index.m3u8'));
    expect((screen.getByLabelText('Film video') as HTMLVideoElement).autoplay).toBe(false);
  });

  it('ignores a recovery decision that arrives after a version switch', async () => {
    let finishPrevious!: (options: typeof direct & { resolved_item_id: string }) => void;
    api.getLocalPlaybackOptions.mockReturnValueOnce(new Promise((resolve) => { finishPrevious = resolve; }))
      .mockResolvedValue({ ...direct, resolved_item_id: 'selected' });
    const onOptions = vi.fn();
    const props = { itemId: 'requested', kind: 'video' as const, onOptions, poster: null, title: 'Film' };
    const view = render(<LocalLibraryPlayer {...props} />);
    view.rerender(<LocalLibraryPlayer {...props} request={{ version_id: 'selected' }} />);
    await waitFor(() => expect(onOptions).toHaveBeenCalledWith(expect.anything(), 'selected', 'selected'));
    await act(async () => finishPrevious({ ...direct, resolved_item_id: 'previous-replacement' }));
    expect(onOptions).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Film video').getAttribute('src')).toBe('/api/library/selected/media?exact=true');
  });

  it('takes the prefetched decision, adopts the early session, and holds the conversion while it plays', async () => {
    const release = vi.fn();
    prefetch.takePrefetchedOptions.mockReturnValue(Promise.resolve({ ...direct, mode: 'transcode' }));
    prefetch.holdConversion.mockReturnValue(release);
    api.startLocalPlaybackSession.mockResolvedValue({ session_id: 'early', mode: 'transcode', playback_url: '/api/playback-sessions/early/index.m3u8', start: 0 });
    api.stopLocalPlaybackSession.mockResolvedValue(undefined);
    const { unmount } = render(<LocalLibraryPlayer itemId="i3" kind="video" poster={null} title="Film" />);
    await waitFor(() => expect(prefetch.adoptSpeculativeStart).toHaveBeenCalledWith('i3', 'early'));
    expect(prefetch.holdConversion).toHaveBeenCalledTimes(1);
    expect(prefetch.holdConversion.mock.invocationCallOrder[0]).toBeLessThan(api.startLocalPlaybackSession.mock.invocationCallOrder[0]);
    expect(api.getLocalPlaybackOptions).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    unmount();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('lets the conversion hold go when the start fails', async () => {
    const release = vi.fn();
    prefetch.takePrefetchedOptions.mockReturnValue(Promise.resolve({ ...direct, mode: 'transcode' }));
    prefetch.holdConversion.mockReturnValue(release);
    api.startLocalPlaybackSession.mockRejectedValue(new Error('The server is busy.'));
    render(<LocalLibraryPlayer itemId="i4" kind="video" poster={null} title="Film" />);
    await waitFor(() => expect(release).toHaveBeenCalledTimes(1));
  });
});

describe('LocalLibraryPlayer stopped by the server owner', () => {
  it('says so when the direct file answers 403 stopped_by_admin', async () => {
    api.getLocalPlaybackOptions.mockResolvedValue(direct);
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: { code: 'stopped_by_admin', message: 'Stopped' } }), { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);
    render(<LocalLibraryPlayer itemId="i9" kind="video" poster={null} title="Clip" />);
    const video = await waitFor(() => { const el = screen.getByLabelText('Clip video'); expect(el.getAttribute('src')).toBeTruthy(); return el; });
    fireEvent.error(video);
    expect((await screen.findAllByText('Playback was stopped by the server owner.')).length).toBeGreaterThan(0);
    vi.unstubAllGlobals();
  });
});

describe('LocalLibraryPlayer HEVC fallback', () => {
  const hevc = { mode: 'remux', reason: null, facts: { container: 'matroska', video_codec: 'hevc', audio_codec: 'dts', width: 1920, height: 1080, duration: 7000 }, audio_tracks: [], quality_heights: [720] };
  const copy = { session_id: 'copy', mode: 'remux', kind: 'audio', playback_url: '/api/playback-sessions/copy/index.m3u8', start: 600 };
  const encode = { session_id: 'enc', mode: 'transcode', kind: 'video_hw', playback_url: '/api/playback-sessions/enc/index.m3u8', start: 600 };
  const props = { itemId: 'borat', kind: 'video' as const, poster: null, title: 'Borat', startAt: 600 };
  afterEach(() => { localStorage.clear(); vi.useRealTimers(); });

  it('renegotiates failed AV1 and HEVC outputs independently of the source codec, preserving the resume point', async () => {
    const source = { ...direct, mode: 'transcode', video_codec: 'av1', facts: { ...direct.facts, video_codec: 'vp9' } };
    api.getLocalPlaybackOptions.mockResolvedValueOnce(source)
      .mockResolvedValueOnce({ ...source, video_codec: 'hevc' })
      .mockResolvedValueOnce({ ...source, video_codec: 'h264' });
    for (const codec of ['av1', 'hevc', 'h264']) api.startLocalPlaybackSession.mockResolvedValueOnce({
      session_id: `modern-${codec}`, mode: 'transcode', kind: 'video_hw', video_codec: codec,
      playback_url: `/api/playback-sessions/modern-${codec}/index.m3u8`, start: 600,
    });
    api.stopLocalPlaybackSession.mockResolvedValue(undefined);
    render(<LocalLibraryPlayer itemId="modern" kind="video" poster={null} title="Modern clip" startAt={600} />);
    await waitFor(() => expect(hlsCalls.handlers).toHaveLength(1));
    hlsCalls.handlers[0]('error', { fatal: true, type: 'mediaError' });
    await waitFor(() => expect(hlsCalls.handlers).toHaveLength(2));
    expect(localStorage.getItem('lumina.av1Failed')).toBe('1');
    hlsCalls.handlers[1]('error', { fatal: true, type: 'mediaError' });
    await waitFor(() => expect(hlsCalls.handlers).toHaveLength(3));
    expect(localStorage.getItem('lumina.hevcFailed')).toBe('1');
    expect(api.startLocalPlaybackSession).toHaveBeenLastCalledWith('modern', 600, undefined);
    expect(api.stopLocalPlaybackSession).toHaveBeenCalledWith('modern-av1');
    expect(api.stopLocalPlaybackSession).toHaveBeenCalledWith('modern-hevc');
    hlsCalls.handlers[2]('error', { fatal: true, type: 'mediaError' });
    expect((await screen.findAllByText('Playback of the converted file failed.')).length).toBeGreaterThan(0);
    expect(api.startLocalPlaybackSession).toHaveBeenCalledTimes(3);
  });

  async function playCopiedHevc() {
    api.getLocalPlaybackOptions.mockResolvedValueOnce(hevc).mockResolvedValueOnce({ ...hevc, mode: 'transcode' });
    api.startLocalPlaybackSession.mockResolvedValueOnce(copy).mockResolvedValueOnce(encode);
    api.stopLocalPlaybackSession.mockResolvedValue(undefined);
    render(<LocalLibraryPlayer {...props} />);
    await waitFor(() => expect(hlsCalls.handlers).toHaveLength(1));
  }

  it('re-asks once without HEVC at the same position when hls.js cannot decode it', async () => {
    await playCopiedHevc();
    hlsCalls.handlers[0]('error', { fatal: true, type: 'mediaError' });
    await waitFor(() => expect(api.startLocalPlaybackSession).toHaveBeenCalledTimes(2));
    expect(api.startLocalPlaybackSession).toHaveBeenLastCalledWith('borat', 600, undefined);
    expect(api.getLocalPlaybackOptions).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem('lumina.hevcFailed')).toBe('1');
    expect(api.stopLocalPlaybackSession).toHaveBeenCalledWith('copy');
    await waitFor(() => expect(hlsCalls.sources.at(-1)).toContain('/enc/'));
    expect(screen.queryByText('Playback of the converted file failed.')).toBeNull();
  });

  it('falls back when data arrives but no frame shows within the timeout', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await playCopiedHevc();
    hlsCalls.listeners.hlsFragLoaded[0]('hlsFragLoaded', undefined as never);
    vi.advanceTimersByTime(8000);
    await waitFor(() => expect(api.startLocalPlaybackSession).toHaveBeenCalledTimes(2));
    expect(api.startLocalPlaybackSession).toHaveBeenLastCalledWith('borat', 600, undefined);
  });

  it('falls back only once: a second failure shows the failure state', async () => {
    api.getLocalPlaybackOptions.mockResolvedValue(hevc);
    api.startLocalPlaybackSession.mockResolvedValueOnce(copy).mockResolvedValueOnce({ ...copy, session_id: 'copy2' });
    api.stopLocalPlaybackSession.mockResolvedValue(undefined);
    render(<LocalLibraryPlayer {...props} />);
    await waitFor(() => expect(hlsCalls.handlers).toHaveLength(1));
    hlsCalls.handlers[0]('error', { fatal: true, type: 'mediaError' });
    await waitFor(() => expect(hlsCalls.handlers).toHaveLength(2));
    hlsCalls.handlers[1]('error', { fatal: true, type: 'mediaError' });
    expect((await screen.findAllByText('Playback of the converted file failed.')).length).toBeGreaterThan(0);
    expect(api.startLocalPlaybackSession).toHaveBeenCalledTimes(2);
  });

  it('a direct HEVC file the element cannot decode is re-asked as a conversion', async () => {
    api.getLocalPlaybackOptions.mockResolvedValueOnce({ ...hevc, mode: 'direct', facts: { ...hevc.facts, container: 'mp4', audio_codec: 'aac' } }).mockResolvedValueOnce({ ...hevc, mode: 'transcode' });
    api.startLocalPlaybackSession.mockResolvedValue(encode);
    api.stopLocalPlaybackSession.mockResolvedValue(undefined);
    render(<LocalLibraryPlayer {...props} />);
    const video = await waitFor(() => { const el = screen.getByLabelText('Borat video') as HTMLVideoElement; expect(el.getAttribute('src')).toBeTruthy(); return el; });
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 4 } });
    fireEvent.error(video);
    await waitFor(() => expect(api.startLocalPlaybackSession).toHaveBeenCalledWith('borat', 600, undefined));
    expect(screen.queryByText(/failed|cannot/i)).toBeNull();
  });
});


it('shows a playback capacity reason and releases direct playback when leaving', async () => {
  api.getLocalPlaybackOptions.mockRejectedValue(new ApiRequestError('Your playback session limit is reached.', 429));
  api.stopDirectPlayback.mockResolvedValue(undefined);
  const view = render(<LocalLibraryPlayer itemId="capacity-item" kind="video" poster={null} title="Film" />);
  expect(await screen.findByText('Your playback session limit is reached.')).toBeTruthy();
  expect(screen.queryByLabelText('Film video')).toBeNull();
  view.unmount();
  expect(api.stopDirectPlayback).toHaveBeenCalledWith('capacity-item');
});
