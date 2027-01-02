# Release notes

## Lumina 0.9.1

- **Music imports** · Lumina measures loudness and generates waveforms for new and changed tracks automatically. Eligible tracks become available to Similar Tracks and playlist suggestions without anyone opening them first.
- **Recovery** · The server resumes unfinished music after restart and fills in missing waveforms on older tracks. Large libraries may see additional background work after upgrading.
- **Scheduling** · Music waits for a quiet server and respects an existing maintenance window. Video and caption schedules are unchanged. No app update or database migration is required.

## Lumina 0.9.0

- **Music discovery** · Find similar tracks, preview an alternate playlist order and suggest additions using cached waveform and loudness measurements. Previewing a mix leaves the saved playlist intact.
- **Listening rooms** · A household member can host a temporary room. Other signed-in members can follow the host and suggest songs. The server checks library access for each listener. Restarting the server clears active rooms.
- **Native Apple player** · Eligible long recordings now use file segments for normalization, gapless playback and crossfade. Choose adaptive transitions or tune ten parametric EQ bands and save headphone profiles. Signal Path reports gain and fallback behavior.
- **iPhone** · Explore live Horizon visuals, reorder upcoming tracks while keeping the next song pinned, request a compatible wired output rate, discover Sonos speakers and use music shortcuts. CarPlay requires a separately entitled build.
- **Distribution** · Server updates provide the new APIs. Native changes require an updated Apple app. Room playback follows the host on a best-effort basis and can drift between devices.
- **Upgrade** · Schema 44 is unchanged. Back up application data and keep the current image before upgrading. [Operator guide](https://github.com/shiftedx/lumina/blob/v0.9.0/docker/README.md#upgrades)

## Lumina 0.8.0

- **Now Playing** · Sleeve puts album artwork, playback controls and Up Next together. Horizon pairs full-size artwork with synced lyrics when available. Open Signal Path to check the recording, audio processing and known output details.
- **Seeking** · Lumina prepares private waveforms during background audio analysis. Tracks without waveform data keep the standard seek bar.
- **Browsing** · Inspect episode details before playback. The Watch synopsis follows the selected title. Large music collections and restricted library pages load less data at once.
- **Playback** · Improve audio sync for converted sound, preserve static ASS subtitle placement and release watched HLS segments from the browser buffer.
- **Upgrade** · Schema 44 is unchanged. Back up application data and keep the current image before upgrading. [Operator guide](https://github.com/shiftedx/lumina/blob/v0.8.0/docker/README.md#upgrades)

## Lumina 0.7.3

- **First startup** · Initialize empty `app.db` files. Commit schema creation and its version stamp together so a restart can retry interrupted first startup. [#411](https://github.com/shiftedx/lumina/issues/411)
- **Owner setup** · Open sign-in if account creation succeeded but setup was interrupted. Sign in to resume onboarding without reloading. [#412](https://github.com/shiftedx/lumina/issues/412)
- **Upgrade** · Schema 44. Back up application data and retain the running image before updating. [Operator guide](https://github.com/shiftedx/lumina/blob/main/docker/README.md#upgrades)
- **Credit** · [@l0cs](https://github.com/l0cs) for both reports and proposed fixes.

## Lumina 0.7.2

- **Music Home:** Customize shelves, resume a shared queue, preview instant mixes, append or replace the queue, and save mixes as playlists. Download albums for offline listening in the browser on HTTPS or loopback. To use the previous music browse experience, set `LUMINA_MUSIC_REWORK_ENABLED=false` with the 0.7.2 Compose file.
- **Finamp:** Serve timed and plain lyrics from the Lumina library through the optional Jellyfin-compatible API.
- **Video playback:** Start HLS playback when the first buffered range begins just after the requested position.
- **Folder watching:** Carry pending directory listings into the next scan batch when slow storage uses up the current batch’s time budget.
- **Watch:** Retire Idea Graph. Existing graph results stay in the database.
- **Database restore:** Hold the restore lock until background writers have stopped, including when shutdown takes longer than expected.
- **Native preview source:** Includes Music Home, mix controls, and improved offline queue continuity for preview builds. Native iOS and tvOS builds are distributed separately.

**Upgrade:** Schema remains 44. Back up application data and retain the running image before updating from 0.7.1. If you use the retired `LUMINA_JELLYFIN_PEOPLE_DIR` setting for cast photos, rename it to `LUMINA_PEOPLE_DIR`. See the [operator guide](docker/README.md#upgrades).

## Lumina 0.7.1

- **Lidarr libraries:** Observe albums by artist so larger collections can refresh without exceeding a single-response limit. Reads retain per-response and aggregate limits, validate identities, and share a cancellable five-minute deadline. Failed or incomplete observations preserve the last successful snapshot.
- **Verification:** Repair stale music workflow, layout and release-budget assertions, stabilize UTC activity-summary and WebKit playback test fixtures, and document the generated media fixture prerequisite for the full gate.

**Upgrade:** Schema remains 44; no database migration from 0.7.0. Back up application data and retain the running image before updating. See the [operator guide](docker/README.md#upgrades).

## Lumina 0.7.0

- **Web music:** Browse redesigned artist and album pages with larger covers, artwork-derived atmosphere and system sans typography. Artist details sit beneath the portrait; album titles and years share an aligned row, with compact, expandable file-quality details below.
- **File quality:** Inspect source format, bitrate, bit depth and sample rate across albums, tracks and artist discographies. Mixed and incomplete metadata stay explicit; album average bitrates use complete, duration-weighted track data. Source-file information remains distinct from playback/output quality.
- **Music navigation:** Start on Artists, remember each member's last explicit Artists/Albums choice, and honor explicitly linked views.
- **Native preview source:** Use SF Pro throughout iOS and tvOS, improve the music player on standard iPhones, show actual playback-quality information, keep the scrub thumb visible only during interaction, and separate secondary controls from transport controls. Add automatic iOS music pagination and source-file details on native artist and album views. Native apps remain separate preview builds; this server release does not install or update them.
- **Deployment:** Finalize deployments with the current image and at most two prior known-good images, retaining stopped rollback pins and cleanup exclusions.

**Upgrade:** Schema remains 44; no database migration from 0.6.1. Back up application data and retain the running image before updating. See the [operator guide](docker/README.md#upgrades).

## Lumina 0.6.1

- **Integrations:** Connect qBittorrent 5.3 using its successful no-content login and port-qualified session cookie. Legacy login remains supported; protected reads and complete snapshots are still required before enabling observation.
- **Settings:** Find Prowlarr, indexers, Lidarr, qBittorrent and NZBGet through Settings search, with the supported services named in Connections → Integrations.
- **Web:** Keep the metadata editor clear of the fixed header and preserve ownership when starting playback or autosaving edits.
- **Native preview source:** Improve Apple TV Library, Requests and remote focus, honor Reduce Motion, and handle hero flicks. Native apps remain separate preview builds; this server release does not install or update them.

**Upgrade:** Schema remains 44; no database migration from 0.6.0. Back up application data and retain the running image before updating. See the [operator guide](docker/README.md#upgrades).

## Lumina 0.6.0

- **Apple TV preview:** Browse available libraries from a dedicated hub, reach media requests from labeled navigation, and approve TV sign-in from an already authenticated phone without retyping the server address.
- **iPhone and iPad preview:** When enabled by the server administrator, Streaming appears on Home and in navigation, with independent recommendations, a live grid, and saved videos. When disabled, remote streaming disappears and saved local videos remain in Library. This release also improves Home scroll-to-top, landscape controls, and playback during rotation.
- **Web:** Browse movie collections, find streaming recommendations and saved videos more easily, and use a compact chapter and moments timeline and simpler playback settings.
- **Server:** Reduce Home and polling reads, recover missing artwork, and surface more useful language availability on media requests.

**Upgrade:** Schema 44. Lumina creates an automatic pre-upgrade backup. See the [operator guide](docker/README.md#upgrades) for upgrade and rollback instructions.


## Lumina 0.5.1

- Cap OMDb at 950 requests in any rolling 24 hours, including failed lookups and connection tests. Persist the allowance, cached IMDb results and unfinished work across restarts.
- Fetch ratings for newly added unscored titles first, then the older missing-score backlog and stale ratings. Reuse partial or empty responses across duplicate titles, independently of TMDB refreshes.

**Upgrade:** schema 41, with an automatic pre-upgrade backup.

## Lumina 0.5.0

- Show IMDb user ratings, Rotten Tomatoes critic percentages, and Metacritic scores on title heroes with readable source logos and score-aware badges. Import named NFO ratings or optionally enrich TMDB-matched titles with an OMDb key; preserve household edits and source precedence.
- Stabilize the watch-page accessibility fixture while retaining touch-target and keyboard-focus checks.
- Keep native library metadata edits permission-aware, with shared lock/revert behavior and hidden-title protection.
- Keep recommendation feedback available while removing explanatory captions and menu headers across web and native apps.
- Bound request deadlines, remote metadata reads, and media-probe output; retain guarded streaming and provider credential isolation.
- Enforce shared book/photo upload admission and encoding-independent XML declaration rejection.
- Run one-operation photo and native book parsers behind a Linux filesystem/libseccomp boundary; preserve codec threads, deadlines and cancellation cleanup.
- Refresh bundled runtimes and locked dependencies, including maintained libarchive with RAR5 support and OpenCV model-output compatibility.
- Keep receiver playback capabilities in memory and prevent database restore from reviving revoked receiver links or mobile pairing codes.
- Revoke existing browser and connected-app credentials when a member's role changes; apply the household's required two-factor policy to native admin actions.
- Bound remote artwork socket I/O across redirects and slow response bodies, releasing fetch capacity on timeout while preserving cached-artwork fallback.
- Preserve the current OAuth, single-use mobile QR pairing, durable photo previews and face-indexing features.

**Operator requirement:** photo processing and native PDF/CBR reads require seccomp and either Landlock ABI 3 or the optional Bubblewrap namespace configuration. The namespace option supports hosts without Landlock while retaining filesystem isolation. Both modes fail closed on missing support. Retain the running image with `scripts/preserve-rollback.sh` before replacing it; see the [operator guide](docker/README.md#retaining-a-rollback-image).

**Upgrade:** schema 40, with an automatic pre-upgrade backup. The optional OMDb key is write-only and omitted from backups. NFO and manual ratings work without OMDb; configure the key under **Manage Server → Connections → Metadata** and refresh metadata to populate existing matched titles.

## Lumina 0.4.0

- YouTube: opt-in personal sessions; encrypted per-user credentials; disconnect revocation; restricted-video fallback.
- Playback: paused-music activity cleanup; Up next preparation; protected-stream handoff; persistent player dismissal.
- Music: shared queues; listening export; artist/album identity; artwork recovery; responsive lyrics; floating mini player.
- Integrations: Sonarr/Radarr inventory and acquisition controls; Lidarr requests; collected-data views; Chromecast handoff.
- Library: bounded discovery and artwork I/O; accurate scan progress; faster Books/manga loading and page turns.
- Interface: compact settings workspaces; branded dropdowns; square gold switches; subject-aware hero framing and motion.
- Server: household/member resource budgets; GitHub release checks; owner update notifications.
- Apple: native iOS/tvOS playback proof; Duo layout and playback lifecycle fixes.
- Upgrade: schema 32; automatic pre-upgrade backup; retain `app-data/totp-key`; Linux amd64/arm64.

## Lumina 0.3.4

This release includes every change merged since 0.3.2 and the remaining music, Books, member-access, and connection-guidance fixes.

- **First-class music.** Dedicated music browsing and listening, improved artist identity matching and credited photographs, local background artwork, retryable artwork refreshes, and stable discographies across partial scans. Original audio and protected manual edits are retained.
- **Books and comics.** A standalone library and reader for EPUB, PDF, CBZ, and CBR, with private visibility, saved reading progress, alternate-format bundles, bounded native parsers, keyboard navigation, RTL manga controls, and opening covers for empty EPUB chapters.
- **Guided media-vault onboarding.** Owners and invited members receive setup guidance tailored to their media and interests.
- **Clear member library access.** Invitations and member settings group Watch, Listen, Read, and Other files, with separate Ebooks and Manga/comics grants. Existing Books grants retain access to both reading views.
- **Connection guidance.** Sonarr and Radarr show their own example addresses, default ports, and API-key instructions.
- **TV playback fixes retained.** Includes all Roku and Android TV fixes from 0.3.2.
- **Updated README screenshots.** Fresh captures show the current Home and Movies UI staged with actual Blender open-movie stills and official posters.

**Upgrade:** Back up your data, pull `ghcr.io/shiftedx/lumina:0.3.4` (Linux amd64/arm64), then restart Lumina. This release includes the additive music and Books schema upgrades introduced after 0.3.2; Lumina creates an automatic pre-upgrade backup. See the [operator guide](docker/README.md) for upgrade and rollback instructions.

## Lumina 0.3.2

TV playback compatibility and audio reliability fixes.

- **Roku:** Fix launch failures that return to the app home screen, silent playback, and Dolby-audio errors. HLS uses separate video and stereo AAC; compatible direct playback retains its original audio.
- **Android TV:** Fix primary media-source selection and HLS fallback when direct playback is disabled.

**Upgrade:** Pull `ghcr.io/shiftedx/lumina:0.3.2` (Linux amd64/arm64), then restart Lumina. Close and reopen the TV app to refresh playback details. No database schema changes. See the [operator guide](docker/README.md).

## Lumina 0.3.1

Lumina 0.3.1 brings the media vault into focus, from a new member’s first invitation to everyday playback and library activity.

- **Library-wide scan progress.** Header Activity now combines downloads with discovery, indexing, and copy stabilization. Indexing shows checked files against discovered totals across concurrent folders. Completed work stays in the total until the remaining scans finish. Members see aggregate counts; scan controls remain owner-only.
- **Dedicated film and TV playback.** Movies and episodes put the player first, with title, synopsis, metadata, and playback actions below. Episodes provide ordered continuation and autoplay; movies show poster and collection context. Resume, quality, subtitles, theater, fullscreen, picture-in-picture, and TV navigation remain available.
- **A new-member journey.** A visual welcome leads into interests and optional creator follows, with back, retry, and skip controls. Setup state remains durable, and following a creator does not download their media.
- **Bespoke media-vault artwork.** Gold-and-charcoal drawings depict a film archive, listening room, creator studio, and security keys. Invitation and welcome artwork use the vault entrance. Shared-link previews and email banners use the scene appropriate to the message.
- **Visually concise email.** Invitations, request updates, security notices, and delivery tests use illustrated banners, clear status, useful details, and one prominent action. Live text, plain-text alternatives, and mail-client fallbacks remain intact.
- **A consistent interface.** Rounded cards, dialogs, and menus share one treatment. Home has a smaller greeting with the date opposite it; Edit home is in the account menu. Theme options align with other actions and highlight the active row. Featured-image edge fades are removed.
- **Playback retry stability.** DASH recovery saves the playback position before teardown, preventing recovery from jumping back to the first few seconds.

The published image is `ghcr.io/shiftedx/lumina:0.3.1` for Linux amd64 and arm64. Installation, backups, and deployment instructions are in the [operator guide](docker/README.md).

This release does not change the database schema. Existing member and media data are retained when updating the running deployment.

## Lumina 0.3.0

Lumina 0.3.0 starts a fresh repository and release baseline, including the existing household media server, library imports and automation, local and remote playback, downloads, collections, recommendations, and Jellyfin-compatible clients.

- **Refresh from the Library.** A visible Refresh action appears beside the library tabs. Members can reload the current view; vault owners also start a full background scan of eligible imported folders. Busy, error, and scan-result feedback keep the action clear.
- **An open interface throughout the app.** Ordinary actions, cards, panels, notices, media frames, and dialogs no longer use decorative outline boxes. Settings fields use underlines; primary actions remain filled, and keyboard focus and selection states remain visible.
- **Quiet page headings.** Automatically focused headings no longer show a rectangular focus outline. Keyboard and television navigation continue to work, and interactive controls retain their focus indicators.
- **Existing playback reliability.** The baseline includes remote quality recovery, persistent HLS quality selections, corrected local seek timestamps, unavailable-source recovery, and subtitle stability.

The published image is `ghcr.io/shiftedx/lumina:0.3.0` for Linux amd64 and arm64. Installation and backup instructions are in the [operator guide](docker/README.md).

This release does not change the database schema. Earlier Git release tags and release downloads have been removed as part of the baseline reset.
