# Music Rework Release 1 qualification

[Music Rework rollout issue](https://github.com/shiftedx/lumina/issues/355) · [Shared workflow contract](music-home-and-queue-workflows.md) · [Performance baseline](music-home-baseline.md)

## December 2 qualification

On `fded9dd`, real-server Chrome checks on phone and desktop passed for Music Home, keyboard shelf editing, explicit resume and downloads. Mix preview left the queue unchanged, playlist save completed, and both append behind Wait and confirmed replacement passed. In a two-browser conflict, the competing revision and queue survived. Authenticated server checks also passed for member isolation, private-seed denial, stale revisions, duplicates and Wait. Both the capability-disabled server and the older `a453323` server returned the viewer to Browse and preserved the paused queue until explicit playback.

A cold offline restart restored a paused queue. After explicit playback, seeking and a competing edit, Keep this device preserved duplicate occurrences and Wait. The offline verifier required a fresh-fixture retry after it lost the expanded player locator.

All eight matched web median comparisons passed. The run used Chrome 158 on loopback, four alternating rounds and 20 fresh contexts per revision per viewport. The Albums comparison used `a453323`; actual Music Home readiness used `79561d7` and ended when the seeded Resume control became visible and enabled. Native test processes were active during measurement. First audio and Next measured buffered Web Audio scheduling. [Samples, comparisons and host load](evidence/music-home/web-loopback-2026-12-02.json).

| Candidate metric | Desktop median / p95 (ms) | Phone median / p95 (ms) |
| --- | --- | --- |
| Music Home ready | 817.5 / 834.0 | 821.2 / 847.9 |
| Albums ready | 820.4 / 875.2 | 818.2 / 824.5 |
| First audio | 117.6 / 169.4 | 126.7 / 141.1 |
| Manual Next | 82.6 / 89.4 | 81.6 / 89.8 |

### Signed Debug simulator checks

The simulator runs started from `fded9dd` and used disposable #343 fixtures. Unsigned Debug attempts stopped at Keychain error `-34018` during sign-in. Local signing with the simulator entitlements allowed the runs below to exercise the actual workflows.

| Simulator | Workflow | Passing time |
| --- | --- | ---: |
| iPhone 17, iOS 26.5 | Cold offline restore, explicit downloaded playback, reconnect and Keep this device preserving duplicates, pending acquisition and Wait | 129.449 s |
| iPhone 17, iOS 26.5 | Album Instant Mix and Track Radio, playlist save with unchanged queue revision, and preview controls after foreground return | 111.438 s |
| iPad (A16), iPadOS 26.5 | Background and foreground continuity with the same active track and queue, and advancing playback | 80.175 s |
| iPad (A16), iPadOS 26.5 | Accessibility Large shelf hide, reorder and reset, followed by Browse using the verified XCTest transition | 115.699 s |
| Apple TV 4K, tvOS 27.0 | Paused Home restore, Back focus, Remote Play/Pause and legacy Browse playback on the enabled fixture | 124.835 s |
| Apple TV 4K, tvOS 27.0 | Contextual mix entry and dismissal, return to originating focus and unchanged queue | 130.709 s |
| Apple TV 4K, tvOS 27.0 | Continuation opt-in, system Home and foreground, and the next recommendation at natural end | 108.819 s |
| Apple TV 4K, tvOS 27.0 | Download both tracks, cold-launch forced offline, restore paused, explicitly resume local audio and recover after a purge | 156.037 s |
| Apple TV 4K, tvOS 27.0 | With the playlist focus repair, restore focus to the initiating row on Back and complete the same offline journey twice | 141.215 s and 142.290 s |

On iPhone and iPad, XCTest could see the Browse row and still report it as unhittable. The corrected journey uses the row's center when the visible, enabled Browse control has no XCTest activation point, and verifies arrival in the catalog. The iPhone mix journey uses frame-based gestures for the album, Instant Mix and the Track Radio long press. The iPad shelf journey passed twice at Accessibility Large.

The first Apple TV offline run returned from the playlist to Music Home with no focused control, and directional presses could not reach Downloads. Two unchanged retries could reach Downloads. An explicit assertion on the original build then reproduced the loss of focus on the initiating playlist row before any directional presses. The repair presents the playlist over the mounted Music Home view to preserve its focus context and retains the Now Playing bar. The new assertion passed, and the original workflow verified resumed downloaded audio, an advancing clock and unavailable recovery after a purge. The adjacent Browse shortcut focus test also passed in 66.104 s.

The current native Core suite passed 59 focused tests. Authenticated capability probes on enabled and disabled `fded9dd` servers returned HTTP 200 and the selected setting. `a453323` returned HTTP 404. All three probes preserved the checkpoint, duplicates and Wait, and the current native Core executable passed direct, compatible and progressive playback against each server.

### Native timing

Both Apple TV 4K runs used tvOS 27.0, locally signed Debug builds and the same #343 fixture recipe. The candidate included the playlist focus repair. The matched pair met all three #343 budgets. One other Xcode job finished during candidate setup, before Browse timing began. The process monitor observed zero other Xcode jobs during all six timed intervals. [Samples and process overlap](evidence/music-home/native-simulator-2026-12-02.json).

| Apple TV proxy | `a453323` (ms) | Candidate (ms) |
| --- | ---: | ---: |
| Browse ready | 21,137 | 22,242 |
| First audio | 11,943 | 12,245 |
| Manual Next | 8,266 | 8,480 |

iPhone Music Home reached the enabled Resume control in 12,862 ms and kept the player closed. An overlapping Xcode job makes this a functional checkpoint. Both initial iPhone Browse journeys reached the album and then stopped at its XCTest activation point. The candidate passed Browse, Play and Next in a signed Debug functional retry in 87.072 s after requiring a visible album, applying the existing center-tap fallback and confirming a pause at teardown. The iPhone matched comparison and native beta p95 cohorts remain open. The physical iPhone was unavailable, and Xcode listed no physical iPad or Apple TV for this run. Physical-device, receiver and owner TestFlight checks remain open.

## November 20 dogfood and TestFlight handoff

- **Real-server qualification** passed on product source `fcffcc6`. Chrome desktop and phone covered Music Home browse and play, preview with a stable session revision, playlist save, append behind Wait, replace, downloads, and opt-in continuation with a second-browser conflict. One persistent browser profile saved audio, cold relaunched with browser networking disabled, stayed paused until Resume, and reconciled a competing revision with Keep this device. The final server queue preserved duplicates and Wait. The authenticated server checks also passed member isolation and Finamp-shaped track, album and artist mixes. Two initial fixture or locator failures passed on fresh-fixture retries. [Real-server evidence](evidence/music-home/real-server-qualification.json).
- **Web timing** used 20 fresh Chrome contexts per viewport per revision. The baseline and candidate alternated order over four rounds on one loopback host. All six #343 median budgets passed for buffered playback. Browser p95 is reported below. Native devices and field timing remain part of tester qualification. [Raw samples and budget checks](evidence/music-home/web-loopback-p95.json).
- **Live server dogfood** runs the linux/amd64 0.7.1 candidate from `fcffcc6`, manifest `sha256:f46a46da7d018a84fb99ac5f229994ba8bb4d7ced672033053c7be7ceae9b47e`. The hosted build passed normal entrypoint, bootstrap, frontend, FFmpeg and model checks. Live disabled → enabled → disabled → enabled passed health, deployed frontend asset identity, anonymous capability denial, and exact comparison of all five existing queue snapshots. The populated disposable rehearsal covered playlist, shelf layout and offline download preservation and actual rollback. Live retention verified three images and two stopped isolated rollback pins, after a consistent schema 44 backup passed SQLite integrity. Browser offline verification uses loopback or HTTPS. The configured live dogfood origin uses LAN HTTP. [Hosted image build](https://github.com/shiftedx/lumina/actions/runs/44829088559), [Live rollout receipt](evidence/music-home/live-dogfood.json).
- **TestFlight preparation** produced signed iOS and tvOS 0.1.0 (356) IPAs and Organizer archives from `79561d7`, with matching app and dSYM UUIDs, verified SHA-256 checksums, source snapshot and a What to Test guide. Build 356 is locally reserved. App Store Connect build-number availability, upload, processing and tester access remain open. Physical validation is tracked in #349–#353 and #355. [Signing and provenance evidence](evidence/music-home/testflight-staging.json).

| Browser loopback p95 (ms) | Browse ready | First audio | Manual Next |
| --- | ---: | ---: | ---: |
| Desktop baseline → candidate | 934.8 → 919.3 | 343.3 → 327.4 | 153.3 → 116.0 |
| Phone viewport baseline → candidate | 898.7 → 935.9 | 198.7 → 220.6 | 102.7 → 129.7 |

## Release evidence as of November 24

| Acceptance row | Evidence and remaining work |
| --- | --- |
| Real-server journey, web qualification and rollout rehearsal | Passed on `fcffcc6`. The November 20 rollout receipt records the live capability cycle, preserved queue snapshots, backup check and retained-image state. The populated loopback rehearsal covered archived playlist, layout and offline audio continuity across rollback. |
| Repository gate and candidate identity | The full gate passed on `fcffcc6`. The staged archive source `79561d7` and the #357 squash merge `66f6b9a` differ from that source only in documentation. Later changes to `main` have a separate verification history. |
| TestFlight preparation | Both build 356 Organizer archives passed deep, strict code-signature verification. All 1,019 recorded package checksums matched and both executable UUIDs matched the retained dSYMs. App Store Connect required sign-in during the status check. Build-number availability, upload, processing and owner tester assignment remain open. |
| Native timing | Prior Debug simulator checkpoints used intermediate product revisions `f7ff414` on iPhone and `939ba44` on Apple TV. The staged revision includes later native changes. Repeat matched baseline and staged-source samples on a quiet host to measure the final candidate. Field beta timing requires tester access and device samples. |
| iPhone, iPad and Apple TV qualification | Simulator workflows cover shelf layout, mix dismissal, paused restart, reconnect and tvOS focus. The physical matrix below remains open for VoiceOver speech, device lock, radio-off and retained-cache launches, AirPlay and Chromecast handoff, and Siri Remote navigation and playback controls. |

## Disposable fixture

Build the production frontend and launch a new #343 proof server per mutating browser or simulator journey. Run the shared server verifier before using its resulting queue for a frontend smoke. Use freshly provisioned queues for the offline and mix journeys. Fixture manifests and response credentials stay local.

| Surface | Verification |
| --- | --- |
| Server | `scripts/e2e/verify_music_server.py` for web and native contracts. `scripts/e2e/verify_finamp_instant_mix.py` for Finamp-shaped requests. |
| Web Chrome | `frontend/scripts/verify-music-home.mjs`, `verify-music-mix.mjs`, `verify-music-continuation.mjs`, `verify-music-offline-resume.mjs` against separate fixtures. Include 1440×900 desktop and 390×844 phone viewports. |
| iOS | `NativePhoneMusicHomeTests` against enabled, disabled and older servers. Use iPhone and regular-width iPad. Run `NativeMusicBaselineTimingTests/testMusicBrowsePlayAndNextTiming` with the baseline runtime. |
| tvOS | `NativeTVMusicHomeTests` against enabled, disabled and older servers. Run the timing test from the same class as iOS. Record Siri Remote workflow on an Apple TV. |

Native offline and purge proofs require the test app built with `LUMINA_UI_TESTING`. Pass `LUMINA_APPLE_PROOF_FIXTURE` to the selected scheme and set `SWIFT_ACTIVE_COMPILATION_CONDITIONS` to `$(inherited) LUMINA_UI_TESTING`. Confirm the offline screen before accepting downloaded playback as evidence.

Capability comparison servers use the same #343 fixture. The enabled and disabled servers use the candidate build with `LUMINA_MUSIC_REWORK_ENABLED=true` and `false`. The older server uses `a453323`, where connected-app Audio and checkpoints exist and the Home capability endpoint returns 404.

## Browser timing checkpoint

Chrome 157, Apple M4 Max, five loopback samples per viewport. Values are median milliseconds. The candidate measurement includes Home, mix controls, continuation and offline resume. [Raw samples](evidence/music-home/web-release-1.json).

| Surface | Browse ready | First audio | Manual Next |
| --- | ---: | ---: | ---: |
| Desktop baseline → candidate | 877.9 → 823.8 | 169.3 → 124.6 | 96.3 → 85.4 |
| Phone baseline → candidate | 827.4 → 822.2 | 153.9 → 135.1 | 84.6 → 85.2 |

Both web cohorts met the #343 median regression budgets. Beta p95 cohorts remain open.

## Native timing checkpoint

The first passing Apple TV simulator run with the Browse Music shortcut measured **25,971 ms** Browse, **14,394 ms** First Audio and **9,150 ms** Next. The corresponding #343 samples were 21,169 ms, 11,884 ms and 8,168 ms. Browse and First Audio exceeded the 15% threshold on these single samples. Next was within the threshold. Collect matched repeats on a quiet host before qualifying the budget. [Apple TV timing markers](evidence/music-home/tvos-release-1.json).

After the Browse focus correction in `939ba44`, `testMusicBrowsePlayAndNextTiming` passed on the same tvOS 27.0 simulator and #343 fixture. **22,481 ms** Browse, **12,573 ms** First Audio and **8,412 ms** Next were within 15% of their respective baselines. This is one qualifying simulator sample. Physical-device and beta p95 cohorts remain open. [Updated Apple TV timing markers](evidence/music-home/tvos-release-1-focus-fix.json).

On iPhone 17 / iOS 26.5, `testMusicBrowsePlayAndNextTiming` at `f7ff414` passed in 113.104 s, including Stop. The timing harness tapped the visible Play and Next buttons by coordinate when XCTest reported them unhittable. Browse was **23,249 ms**, First Audio **5,441 ms** and Next **4,724 ms** under concurrent host workloads. Relative to the recorded #343 samples of 13,242 / 4,599 / 4,334 ms, Next was within 15%, while Browse and First Audio exceeded their limits. [iPhone timing markers](evidence/music-home/ios-release-1.json).

In a matched rerun with the same button controls, the #343 baseline measured **12,965 / 4,447 / 3,919 ms** and the candidate **17,869 / 4,730 / 3,870 ms**. First Audio and Next met the 15% limit. The full Browse path took 4,904 ms longer in XCTest and included an additional Browse action after Home. A separate `testMusicHomeReadyTiming` run reached the visible, enabled Resume control in **13,679 ms**, 5.5% above baseline Browse readiness and within the #343 Browse-or-Home limit. The player stayed closed. These are individual simulator samples. [Matched markers](evidence/music-home/ios-release-1.json).

## Staging gates

1. Complete [Finamp mobile verification](finamp-compatibility.md), [physical-device qualification](../../apple/docs/device-validation.md) and the full repository check on the release revision. Record iPhone/iPad VoiceOver and Dynamic Type, phone background/lock, AirPlay and Cast receiver checks, Apple TV Siri Remote focus and Play/Pause, and disconnected retained and purged downloads.
2. Start the candidate web/server rollout with `LUMINA_MUSIC_REWORK_ENABLED=false` and a pinned [rollback image](../../docker/README.md#retaining-a-rollback-image). Record the image digest, server version and release source revision. Confirm normal music browse, controls and queue checkpoints.
3. Enable for dogfood. Verify Home, preview/append/replace, playlist save, album download, offline resume and reconnect conflict. Repeat disable and re-enable with the queue active and check the existing layout, queue, playlists and local downloads.
4. Stage the matching iOS and tvOS TestFlight builds using [the distribution runbook](../../apple/docs/testflight.md). Record build numbers and tester availability separately. Complete the retained-image rollback verification and attach the evidence to #355.

Local packaging preflight passed for iOS and tvOS Release device archives from `939ba44`, `f7ff414` and the combined native product source `f741b35`. Independent validation of the combined unsigned archives used build `0.1.0 (355)` and checked identity, device platform, artwork, privacy manifest, symbols and fixture exclusion. Build 356 superseded that packaging checkpoint with signed exports. [Signing and provenance evidence](evidence/music-home/testflight-staging.json).

## Physical-device evidence

| Hardware | Record |
| --- | --- |
| iPhone and iPad | VoiceOver speech and traversal through Home and mix actions, including shelf reordering. Verify large Dynamic Type and the active queue and mini-player through size changes. |
| iPhone | With playback active, exercise device lock, foreground return and lock-screen controls. Cold-launch in airplane mode, confirm the saved queue stays paused, explicitly play the download, then reconnect after a competing edit. |
| AirPlay and Chromecast receivers | On iPhone, confirm acknowledged playback transfer and return. Verify continuation does not append while the receiver owns playback. |
| Apple TV and Siri Remote | Use directions, Select and Back to edit Home, resume the paused queue and verify originating focus. Exercise Home/foreground and hardware Play/Pause. Cold-launch disconnected with retained audio, then record recovery after a cache purge. |

Record the tested revision, app build, device and OS, output route, network state, observed queue and saved position. Keep receiver and server addresses, account identifiers and credentials out of issue evidence.

On November 24, the physical iPhone was unavailable in Xcode. Xcode showed no physical iPad or available paired Apple TV. Apple TV receivers returned their hardware identity over AirPlay from a local network path. Their receiver endpoints were unreachable from the development Mac. The physical Siri Remote, spoken VoiceOver, airplane mode and audible receiver handoff checks remain open.

## Disposable container rehearsal

On November 20, `ae3714a` built from the repository Dockerfile as Linux arm64, with source label `ae3714a86a3963a7d0c4f77f6aa5512d74df1dc3`, version `0.7.1` and local image ID `sha256:fd772ab101b2c8e3368c9f8e5274609b1436ca604de700db6527c4f20cac07aa`. The packaged model smoke downloaded and verified its pinned fixtures, returned 384-dimensional embeddings and transcribed the synthetic audio sample.

1. Booted the published `0.7.1` predecessor against a fresh #343 volume. Retained its exact image in a stopped rollback pin with health checks, restart, networking and mounts disabled.
2. Recreated the isolated Compose service with the candidate and `LUMINA_MUSIC_REWORK_ENABLED=false`. Chrome signed in, resolved the Home deep link to legacy browse and retained the checkpoint.
3. Enabled Music Home, customized shelves, resumed and paused the queue, and downloaded both fixture album tracks. The saved checkpoint retained duplicate occurrences and the Wait entry.
4. Disabled the feature again. The stored queue revision, entries, cursor, position and shared playlist survived. Chrome's standalone offline page still played the saved download. Enabling again restored the member layout and exact checkpoint.
5. Restored the pinned predecessor through the normal entrypoint with the same fixture volume. The service became healthy and preserved the queue and shared playlist. Chrome opened the album catalog.

This was a loopback Compose rehearsal on disposable data. The production image, dogfood setting and TestFlight builds are tracked in #355.

Repeated on the release candidate `939ba44`, Linux arm64 image `sha256:c966a60d3f1f6c96a1af9bdbded7a4442286e6773ef1a6893755347cdd347d3e`. The disabled-first, feature toggle, download retention and rollback sequence all passed on a fresh #343 volume.

## Functional evidence and remaining checks

- The #348 enabled, disabled and actual older-server journeys exercised iPhone 17 and Apple TV 4K. Disabled and older builds retained browse, playback and queue checkpoints on both platforms.
- iPhone Home shelf editing and explicit saved-position Resume passed. On iPad A16 at 820 × 1180 points, `testHomeLayoutAndBrowse` passed hide, reorder, reset and album browse. At Accessibility Large, the editor displayed all five shelf labels and actions. AXe reordered Downloads, verified the new order and reset the shelves. [iPad editor evidence](evidence/music-home/ipad-accessibility-large-shelves.png).
- November 24, iPad A16 on iPadOS 26.5, product revision `8ad792d`, fresh #343 fixture. The mini-player stayed reachable as iPad Windowed Apps resized Music Home from 820 to 375 points wide. Opening it in the narrow window retained the track and album, and the recorded position advanced from 33.6 to 70.3 seconds. After pausing and returning to full width, the player showed 83 seconds and the saved position was 83.879 seconds. The two playable rows, four persisted entries, first cursor and Wait policy matched at each checkpoint. At Accessibility Large, the five editor toggles and reorder actions had labels. Moving Downloads earlier changed the order and Reset restored it. Spoken VoiceOver remains open. [Session and shelf evidence](evidence/music-home/ipad-windowed-continuity.json). [Narrow Music Home capture](evidence/music-home/ipad-windowed-now-playing.jpg).
- November 25, iPad A16 on iPadOS 26.5, standard Dynamic Type and a fresh #343 fixture. `testMiniPlayerPreservesMusicAcrossBackground` passed in 92.459 seconds. XCTest confirmed Lumina was in the background and SpringBoard was foregrounded. After reactivation, the mini-player reopened the same track, the playback clock advanced, and the authenticated server reported the same queue order and selected track. [Lifecycle evidence](evidence/music-home/ipad-windowed-continuity.json).
- iPhone `testContextualMix` passed, including save with unchanged session revision and preview controls after foreground return. `testOfflineHomeResume` confirmed paused launch, explicit Resume and “Downloaded audio” after Music Home Resume began validating the same cached member checkpoint as its offline card.
- iPhone 17 / iOS 26.5 passed two separate fresh #343 journeys at `36b5870`. `testArtistInstantMixDismissalPreservesQueue` opened the fixture artist through the Music browse picker and passed in 82.124 s. `testNowPlayingTrackRadioDismissalPreservesQueue` explicitly resumed the seeded track, verified the track and advancing clock, opened Radio through the phone's Listening Options sheet, and passed in 83.759 s. Both asserted the actual seed, dismissal and unchanged authenticated server queue order and selected entry. Physical VoiceOver remains open.
- On iPhone, `f7ff414` separated Library navigation refresh from compatibility Home loading. The focused regression and 52 adjacent navigation, transport and music tests passed. `d68694e` moved shared queue restoration into the audio session so a root redraw could no longer cancel it after claiming the member's checkpoint.
- iPhone 17 / iOS 26.5 `testOfflineReconnectKeepsDeviceQueue` passed in 128.873 s on fresh #343, with regression coverage in `6a10e2c`. It downloaded the playlist, cold-launched forced offline, explicitly resumed local audio, paused and backgrounded, then cold-launched online after a competing server edit. Both choices appeared in the shared Queue. Keep this device republished the device's duplicate occurrences and pending acquisition with Wait. Physical airplane-mode and route checks remain pending.
- November 25, iPhone 17 on iOS 26.5, product source `2c54e68`, fresh #343 fixture. `testOfflineReconnectKeepsDeviceQueue` passed in 153.332 seconds with a temporary test harness that closed and restored the fixture endpoint. A separate request confirmed connection refusal at cold launch. The normal connectivity path restored the checkpoint paused, and explicit Resume played downloaded audio with an advancing clock. After the endpoint returned and another client edited the queue, Keep this device preserved duplicate occurrences, the pending acquisition and Wait. Physical airplane mode and Apple TV disconnect and purge checks remain open. [Endpoint-loss evidence](evidence/music-home/ios-endpoint-unavailability.json).
- Apple TV passed shelf editing, explicit Resume, focus return from the player and Track Radio dismissal. For Audio-grid album focus, `939ba44` retains the grid while presenting details and keeps the standard Now Playing bar inside the presentation. On fresh #343 fixtures with tvOS 27.0, `testBrowseShortcutReturnsFocus` passed in 57.957 s, `testHomeAndLegacyBrowsePlayback` passed in 117.280 s and `testContextualMixReturnsFocus` passed in 66.676 s. Physical Siri Remote checks remain pending.
- On the same TV runtime, `testOfflineMusicHomeRestoresDownloadedQueue` passed in 140.798 s on a fresh #343 fixture. The test downloaded both tracks, cold-launched with forced offline mode, confirmed the restored queue stayed paused, explicitly resumed local audio, purged the selected file and verified the unavailable message and absence of Resume. Physical disconnect and cache lifecycle checks remain pending.
- Expanded Apple TV `testContextualMixReturnsFocus` passed in 117.425 s after `f98e4a1` included the artist detail actions in the left focus section. The simulated remote opened album and artist Instant Mix, album track radio and Now Playing track radio. Back returned to each initiating action. Idle previews preserved the revision, and the active preview preserved the ordered queue and selected entry.
- After the shared restore change, `testHomeAndLegacyBrowsePlayback` passed again in 117.296 s at `f741b35` on a fresh #343 fixture. The Apple TV simulator retained paused restore, Remote Play/Pause, Back focus and legacy browse/playback.
- On the same TV runtime, `testContinuationOptInSurvivesHomeAndNaturalEnd` passed in 130.403 s against a fresh #343 server. The simulated remote paused the seeded track before editing Listening Options, enabled continuation, resumed and returned from system Home. The server confirmed advancement to an appended contextual recommendation after natural completion. Regression coverage is in `93f250a`.
- Chrome fixture journeys passed Home, contextual mix actions, a real two-browser continuation revision conflict, complete album download and offline cold restart with reconnect conflict resolution. The disabled Home deep link preserved browse and the existing queue.
- The #354 trial passed Finamp 1.0.2 Track InstantMix, playback reporting, original download and offline cold playback on iOS simulator and Android 15 emulator. Album and artist InstantMix also passed on the Android emulator. See the compatibility matrix for the subsequent #356 online timed-lyrics retest. [Compatibility matrix](finamp-compatibility.md).

## Repository checks

- November 20 qualification passed on the exact integration source `fcffcc6` with `mise exec -- make -j1 check BACKEND_WORKERS=2 E2E_TIER_WORKERS=3`. macOS 27.2.1 arm64, Node 22.23.4, Python 3.12.15, SQLite 3.53.1, FFmpeg 8.0.1, and the generated M2TS corpus. The locked Playwright 1.55.1 runner used Chromium 140 and WebKit 26.0 from the pinned install. Its fresh browser cache contained a physical copy of the official Firefox 159 bundle. The aggregate exited 0 in 31m 30s. Bootstrap 18/18 and browser driver 3/3 passed. Backend 5,972 passed with 12 subtests and 20 expected skips. Frontend typecheck, build, CSS budgets and 2,877 unit tests passed. Browser 777/777 passed in 1,453.047 s with zero skips, failures or flakes. [Machine-readable evidence](evidence/music-home/repository-check.json).
- The [pinned Firefox HLS smoke](https://github.com/shiftedx/lumina/actions/runs/44819441818) also passed on hosted macOS 15.8.2 and 26.7.2 using Firefox 141. The [hosted aggregate](https://github.com/shiftedx/lumina/actions/runs/44818190895/job/136571887799) generated fresh M2TS media with FFmpeg 8.0.1 and x265 4.1 and passed both original MEL packet-offset preflights.

- Flutter-built Finamp and the Lumina Apple simulator runs are separate from the repository gate. The final tvOS source compiled for the generic simulator destination.
- The full gate started at `04dc5fa`. The first backend run had 5,969 passes and zero failures, but three generated M2TS corpus skips were rejected. With the corpus configured, four workers reported 5,970 passes, 20 expected skips and failures in child-process timeout and caption bulk admission. Two workers reported 5,971 passes, 20 expected skips and one Jellyfin original-art fallback failure. All three cases passed their isolated retries.
- The November 20 backend full rerun passed 5,972 tests and 12 subtests with 20 expected skips, using the generated M2TS corpus and two workers. The local archive-signing regression also passed.
- Frontend typecheck, production build, CSS budget and 2,877 unit tests passed. The broad Playwright run reported 775 passes, zero test failures and two rejected skips due to missing Firefox. After installing Firefox, the books journey passed with its setup. The existing Firefox transcode case failed twice at 0.1 seconds of playback against the greater-than-one-second assertion. The full repository gate remains open.
- The November 20 Linux ARM64 run used the official Playwright 1.55.1 image. The unchanged Firefox and WebKit media cases passed. A separate Firefox check with identical packaged Jellyfin FFmpeg 8 output still stalled at 0.1 seconds on macOS, while the Linux runtime decoded it. The initial Linux full tier selected 777 cases and reported 734 passes, eight failures, one executed skip and 34 blocked cases. Three cross-platform UI failures passed unchanged on Linux and macOS after `42484a9`. The other failures were in the Linux books and photo fixture environment.
- The second Linux full tier used the official browser runtime with compatible archive and sandbox tools. Books, Photos and media decoding passed. Of 777 selected cases, 740 passed, three failed and 34 did not run. All three failures passed unchanged in serial focused reruns. The palette test passed its original 50 ms warm-focus budget on the quieter host. Bootstrap (18 tests) and browser runner (three tests) checks passed.
- The third Linux full tier passed those three cases in the full run. Of 777 selected cases, 772 passed, one failed and four dependent WebKit cases did not run. The failure was the existing Home artwork decoded-band assertion for a shelf that finished outside the admission band. The unchanged serial rerun passed, including cold and warm samples. The Home shelf and artwork test files match the base branch. All four WebKit media cases passed in the separate macOS broad run. A single clean full-tier report remains open.
- Linux browser reproduction used `mcr.microsoft.com/playwright:v1.55.1-noble` ARM64 with Node 22.19, pinned frontend and Python dependencies, libarchive 3.8.10, libseccomp 2.6.0 and util-linux 2.41.2 `setpriv` with seccomp filtering. `LD_LIBRARY_PATH=/usr/local/lib E2E_REPEAT=1 E2E_TIER_WORKERS=4 make e2e-full` ran against a fresh output directory. Firefox also passed separately with the release-packaged Jellyfin FFmpeg 8 output.
- Aggregate `make check` in the Noble browser container passed bootstrap, browser-runner tests, typecheck and build, then stopped in backend-full with 5,975 passes, ten skips and seven failures. Three depended on Ubuntu FFmpeg or encoder output, one on SQLite 3.45.1's planner, two on running the permission tests as UID 0 and one on the unchanged scan reconciliation path. The two permission cases passed as UID 501. The earlier macOS backend-full and the Linux browser checks exercise their respective environments separately.
- The final standalone Linux full tier reported 742 passes, one timeout in the phone language-request case and 34 dependent cases that did not run. The unchanged phone test passed in a serial retry in 8.4 s. Each selected browser case passed across the full and targeted runs. The single-run gate remains open.
- In a final focused Noble WebKit check, legacy negotiation and remux passed. Both HEVC transcode cases stalled at video time 0 s before the seek assertion. The same media cases passed in the macOS broad run. The playback test and backend source are unchanged between that macOS run and the latest candidate.
- Pinned macOS `mise exec -- make check` at `3f18f5b` passed bootstrap, browser-runner tests, typecheck, production build, CSS budgets, 5,972 backend tests with 20 allowed skips, and 2,877 frontend unit tests. The browser tier reported 738 passed, five failed and 34 dependent cases that did not run. All four Photos cases passed unchanged with four workers on an isolated Vite process. Firefox stalled at 0.1 s in the real HLS playback assertion. Its archived passing fixture and failing fixtures had byte-identical playlist, init and media segments. Focused attempts reproduced the stall with Firefox 141, Playwright Firefox Beta 142.0b4, artifact recording off, headed mode and hardware video decoding disabled. The clean aggregate remains open.
- The Linux follow-up passed six of the seven earlier backend failures on the production Trixie runtime with Jellyfin FFmpeg 8.1.3, an unprivileged test user and temporary files on tmpfs. SQLite 3.46.1 still chose the playback-progress index and a temporary sort in the gallery query-plan test. On Noble, WebKit still stalled at 0 s in both transcode cases with production FFmpeg serving conversions and working GStreamer decode plugins. Legacy-codec negotiation and remux passed. The test assertions stayed unchanged.
