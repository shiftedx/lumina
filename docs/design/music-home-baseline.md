# Music Home fixture and baseline

[#343](https://github.com/shiftedx/lumina/issues/343) · [Workflow contract](music-home-and-queue-workflows.md)

## Run the shared server

From the repository root, install dependencies and build the production web UI. Run the proof server in its own terminal. Use a private fixture path. The server binds to loopback, provisions a disposable database and removes the file when it stops.

```sh
mise exec -- make bootstrap frontend-build
export LUMINA_NATIVE_FIXTURE="$(mktemp -d)/Fixture.json"
LUMINA_MUSIC_HOME_FIXTURE=1 backend/.venv/bin/python -u apple/scripts/proof_server.py
```

- Shared timing album **Signals from a Quiet Observatory**, with two 90-second synthetic AAC tracks. Browser timings use the second member so the verification queue stays available under the owner.
- Owner queue contains two occurrences of the same track, an unresolved **Wait** entry, and a playable track past the Wait boundary. The proof server checks that the resolved projection stops at the boundary.
- The fixture includes **Two Signal Discs**, an untagged MP3, and a member-private album. The proof server checks disc order, fallback metadata and both members’ visibility.
- Clients create offline copies with the normal Download or Save Album action. The fixture contains source media and authorization. Client storage starts empty.
- The generated JSON contains disposable credentials and opaque item IDs. Keep it local. The timing report includes sample data and environment metadata only.

## Web run

```sh
mise exec -- node frontend/scripts/benchmark-music-home.mjs \
  "$LUMINA_NATIVE_FIXTURE" output/music-home-web-baseline.json 5
```

Use installed Google Chrome and a fresh browser context per sample, with the same running server throughout. Browse timing starts with the Albums document navigation and ends when the fixture album is actionable. Playback timings start on the Play or manual Next click and end at immediate Web Audio scheduling or an HTML media playing event with the expected track visible. The last phone run saves the album, reloads the standalone listening page offline and starts a saved track. Scheduling and media events are client proxies for audio onset.

## Native run

Keep the shared proof server running. Set `LUMINA_APPLE_PROOF_FIXTURE` to the same private JSON in the Xcode terminal so the test-only copy phase can find it. Use existing iOS and tvOS simulator destinations with the appropriate runtime.

```sh
xcodebuild test -project apple/Lumina.xcodeproj -scheme Lumina-iOS \
  -destination "id=$IOS_SIMULATOR_ID" -parallel-testing-enabled NO \
  -only-testing:Lumina-iOS-UITests/NativeMusicBaselineTimingTests/testMusicBrowsePlayAndNextTiming \
  LUMINA_APPLE_PROOF_FIXTURE="$LUMINA_NATIVE_FIXTURE"
xcodebuild test -project apple/Lumina.xcodeproj -scheme Lumina-tvOS \
  -destination "id=$TVOS_SIMULATOR_ID" -parallel-testing-enabled NO \
  -only-testing:Lumina-tvOS-UITests/NativeMusicBaselineTimingTests/testMusicBrowsePlayAndNextTiming \
  LUMINA_APPLE_PROOF_FIXTURE="$LUMINA_NATIVE_FIXTURE"
```

Collect the three `LUMINA_PERF` entries with `event=ready` only from a passing run. Native browse spans Audio navigation to a reachable album. Playback spans Play Album on iOS or first-track selection plus opening the player on tvOS to the player clock reaching one second. Next spans manual navigation/activation to the successor title and its advancing clock on iOS, or to the successor title and its track row marked Playing on tvOS. These intervals include simulator UI automation and tvOS focus traversal. Compare native results within the same platform and harness.

## Recorded results

Source `60a5763`, November 19, 2026. Loopback fixture, Apple M4 Max host, macOS 27.2.1. Values are in milliseconds. The web rows are medians. Native rows are individual simulator runs.

| Surface | Samples | Browse ready | First audio | Manual Next |
| --- | ---: | ---: | ---: | ---: |
| Chrome 157 desktop, 1440 × 900 | 5 | 877.9 | 169.3 | 96.3 |
| Chrome 157 phone viewport, 390 × 844 | 5 | 827.4 | 153.9 | 84.6 |
| iPhone 17 simulator, iOS 26.5 | 1 | 13,242 | 4,599 | 4,334 |
| Apple TV 4K simulator, tvOS 27.0 | 1 | 21,169 | 11,884 | 8,168 |

[Raw web samples](evidence/music-home/web.json) · [iOS markers](evidence/music-home/ios.json) · [tvOS markers](evidence/music-home/tvos.json). All Chrome playback markers used Web Audio scheduling. Keyboard Enter opened the fixture album at both viewport sizes. Save Album → standalone offline reload → playback passed on Chrome. The bundled Chromium build saved the AAC album but its offline decoder rejected the source. Use Chrome for this AAC benchmark and retain codec-specific offline qualification for the release.

## Checks

- Fixture startup exercised the real connected-app APIs for both members, private album/track denial, duplicate and Wait queue entries, Wait projection, ordered discs and untagged fallback. The strict fixture boot and proof utility tests passed.
- Web keyboard/accessible layout smoke passed five cases. The fixture benchmark also opened the album with Enter at both viewport sizes.
- Both native baseline journeys passed with accessibility-tree selectors. Apple TV exercised directional focus, Back, and inline Next. The workflow contract specifies VoiceOver order and actions on iPhone/iPad. VoiceOver speech, native offline cold launch and physical receiver/remote qualification remain release checks.
- Type checks and the production build passed. The full backend tier passed 5,959 tests with 20 allowed skips after generating the M2TS corpus. Vitest passed 2,856 tests. The focused Music Rework evidence above is independent of the full browser tier.

## Regression budgets

Use the same host profile, route, fixture and metric definition for each before/after comparison. Rerun each surface after implementation. Use the median for the first checkpoint and capture at least 20 samples per cohort when qualifying p95 for beta. Preserve raw samples and separate buffered and streaming paths.

| Metric | Maximum median regression |
| --- | --- |
| Browse or Home ready | Greater of 15% or 150 ms |
| First audio | Greater of 15% or 100 ms for web scheduling. Greater of 15% or 250 ms for native UI clock proxies. |
| Next track | Greater of 15% or 100 ms for web scheduling. Greater of 15% or 250 ms for native UI clock proxies. |

A matched rerun that exceeds a budget requires a breakdown before beta. Natural audio continuity and physical route behavior have separate device gates.

## C0 paired recording protocol

Build 401 review used `ffb19f2`. Planning began at `a948f48`. Reviewed PR head
`4357807` and merged reference **dff23321570a5f82e762bfc17e6020d77587e9d0**
share tree `5acb33bed26870b95b118181a4d509caa1a874b2`. Use that merge as the reference. Historical
smoke results above cannot clear C0. All four surfaces remain **Unverified**.

QA prepares the run. PM assigns an independent performance reviewer and runs
serially. Verify clean release builds and record the accepted parent and candidate
full SHAs before generating a fresh directory outside the checkout.

```sh
mise exec -- python3 scripts/e2e/music_fixture.py "$PRIVATE_RUN" \
  --parent "$ACCEPTED_PARENT" --candidate "$CLEAN_CANDIDATE"
mise exec -- backend/.venv/bin/python -m unittest scripts.e2e.test_music_baseline
```

Keep one CSV per platform. JS applies to Web only. Duplicate each gate row per device, route, cache
state, metric and reference. The first 30 fields match the companion evidence sheet. Combine the four exports with one header before checking them. This kit supplies no decisions. Keep sanitized pair IDs,
randomized order, build and fixture hashes, ffmpeg version, environment, units,
exact commands, noise, timeouts and samples in `raw/`. Separately archive
reference misses and remediation IDs in `baseline-failures/`, unavailable
equipment and unsupported paths in `missing-hardware/`, and the following
event definitions plus clock calibration in `timing-definitions/`. Never archive
the private proof manifest, live addresses or authenticated traces.

### Physical device qualification

The disposable proof server binds to loopback. Use it for host and simulator
checks only. Keep the loopback guard and disposable credentials private.
For physical devices, use a separately provisioned isolated test server on
the approved test network, populated with the same synthetic album and two
test members. Match the fixture hash, ownership and queue state before testing.
Connect through the normal app setup with the test server address. Record
only anonymized route labels. Never redirect a device to a production library
for these measurements. Without that lab, mark physical results unverified.

### Frozen journey and routes

Use [signals-v1](music-server-contract-verification.md#c0-shared-catalog) and
the second member. Start from empty storage. Open Albums → Signals from a Quiet
Observatory → Play. Inspect Output and return without restarting. Append another
occurrence of track one, move it before track two and confirm [1,1,2] with the
original first occurrence active. Pause at 23 s, await checkpoint, terminate
and reopen. Check paused order, cursor and position before explicit Resume.
Save the album, disconnect completely, cold launch saved inventory and play
track two. Record each step independently, including missing controls.

| Scorecard | Input and route matrix | Repeat |
| --- | --- | --- |
| iPhone | Touch, speaker, wired, Bluetooth loss | Lock, call, VoiceOver, storage pressure |
| iPad | Touch, pointer, keyboard, speaker, Bluetooth loss | Rotate during move, narrow window, restore selection |
| Web | Keyboard, local output, private headset, supported cast receiver | Safari and Chromium, small and wide, zoom, denied storage, member switch |
| tvOS | Physical remote, HDMI, wireless receiver | Focus and Back, HDMI change, VoiceOver, eviction |

Use oldest available supported physical devices plus high refresh, normal and
reduced motion, large text and high contrast. Split direct, buffered and fallback,
DSP settings and receivers. Test pause, next, resume, transfer and loss. Require
one session, no involuntary speaker playback and ≤250 ms position error where
reported. Use perfProbe LAN (2 ms, uncapped), slow/remote (40 ms, 20/5 Mbps
down/up, confirm bitrate headroom) and disconnected local. Record actual shaping.
Cold starts use a fresh profile except pre-saved offline files. Warm returns
retain selection without a metadata refetch.

### Recording and holds

Use one calibrated timebase. Measure input to first meaningful visible change
and route acknowledgment separately (each p95 ≤100 ms). Measure Albums entry
to actionable album (LAN cold/warm and slow cold median targets 900/700/1300 ms,
p95 1500/900/2000 ms). Record Play to first captured non-silent sample on each
output (saved/LAN/remote p95 ≤500/1000/2000 ms). Keep scheduling, clock and
receiver acknowledgment proxies separate. Time reorder to visible feedback,
durable local write and LAN revision separately (p95 ≤100/250/500 ms).
Time offline launch to usable inventory (p95 ≤1 s).

Alternate randomized matched pairs against both merge and accepted parent,
≥30 per configuration and ≥100 for search. Keep failures and slow runs.
Report median, nearest-rank p95, worst and DSP p99. Separate diagnostic traces.
Apply all 14 Performance contract gates independently, including instrumentation
on/off comparisons. Hold hard misses, any zero-count violation and repeatable
cost increases above 5% against either reference (ignore timing deltas below
1 ms for relative comparisons). If paired bootstrap 95% intervals cross 5%,
resample or hold for review. Missing evidence stays open. Repeat after each
wave with 30 minutes of playback while browsing, downloading and editing,
then 60 minutes with route changes and a background job before release.
Discard disposable storage and return to the pinned build for rollback.
