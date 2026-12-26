# Lumina performance and playback checks for build 401

The comparison starts at build 400 (3401106). The Apple changes ship in the clients. Web and API changes require a separate server rollout.

## Repeatable work counts

| Workflow | Before | Candidate | Regression check |
| --- | ---: | ---: | --- |
| Movie-scoped search with one matching moment among 200 items | 200 full item loads | 1 full item load | test_semantic_discovery.py |
| Eight concurrent cold requests for one subtitle track in one process | Up to 8 extractions | 1 extraction | test_v1_subtitle_tracks.py |
| View ten photos with the same people catalog | 10 catalog traversals | 1 traversal | PhotoViewer.test.tsx |
| Expand Explore results after a successful local search | 2 local searches | 1 local search | LuminaKeyboard.test.tsx |
| Read a valid warm artwork file | 1 redundant write | 0 writes | BillboardArtworkPreparationTests.swift |

Local search still applies member visibility before ranking. A synthetic in-memory SQLite run with 40 warm timing samples and five allocation samples per size showed peak traced allocations dropping from about 866 to 430 KiB at 10,000 and 50,000 items. The p95 times changed from 9.11 to 8.77 ms and from 16.52 to 16.63 ms respectively. That supports a memory saving, with no consistent latency change.

The pending request badge skips row retrieval. Offline music counts use the owner index and removal reads keys instead of audio. The reader, transcript, gallery and playlist views avoid rebuilding unchanged content on progress updates or page appends. Server-side series filtering avoids a redundant playability check when the same visible version already satisfies resolution. Recommendation candidates are filtered before sorting.

## Apple TV Home focus

The featured title was a focusable button. The action row also disabled the header while focused. Home now shows static title artwork, with a separate Details action beside Watchlist. Previous, Next and the page controls still browse the carousel. The remote regression test checks single presses from Play and Watchlist to Home and across Library, Requests and Search in both directions. Clicks in a simulator cannot verify the feel of a physical remote swipe.

## Native playback

The iPhone audio test can encounter a retained Music destination. The iPad journey can outlast the original 90-second track. The tests now handle the retained destination, use a 240-second track scoped to the album playback class and check that Pause is available before pressing it. Video navigation uses a single leading-edge gesture on the detail view on iPhone and targets the navigation bar on iPad. The close action queries the player button directly while the controls are visible. Close and Settings now put the 44-point hit area inside their labels. The former Close accessibility frame measured only 24 points. The iPad Settings tap and 720p switch succeeded after this change, although one successful run cannot isolate the cause of the earlier miss.

A separate queue issue can occur when a pending request disappears while the remaining track IDs stay the same. The session now rechecks the Wait boundary on sync and rebuilds lookahead if the transition changes. On physical devices, verify that removing a pending request after the last song allows Repeat All to wrap. Also verify HDR, audio routing and remote focus on real hardware.

## Browser measurements

The full repository check passed all 786 browser cases. The real-stack performance tier recorded the following samples. These are local synthetic measurements and do not predict latency on a specific household server.

| Scenario | Three observations |
| --- | --- |
| Cold direct playback, LAN time to first frame | 337, 183, 186 ms |
| Cold direct playback, slow network time to first frame | 372, 451, 378 ms |
| Movie wall, 20 viewports at 4× CPU throttling | 60, 60, 60 fps with 1, 1, 0 long tasks |
| Albums, first screen on warm LAN | 352, 660, 649 ms |
| Home, first screen on cold LAN | 1,054, 872, 787 ms |

The main entry point used 348,675 gzip bytes against a 354,407-byte limit. Offline music used 82,233 of 82,237 bytes. The offline bundle has only four bytes of headroom.

## Household benchmark

The synthetic household contains 20,000 library items and 500,000 transcript cues. Run the repository's household seed once, then use `scripts/perf/load.py` with six concurrent members, 250 ms think time, 60 seconds and the built web UI. Both initial runs reported zero page errors. The 30-page scroll rendered 1,860 cards on build 400 and 1,864 on the candidate.

| Measurement | Build 400 | Build 401 |
| --- | ---: | ---: |
| Main-thread time for 30 pages | 4,101 ms | 3,363 ms |
| JS heap at the end of scrolling | 39.3 MB | 30.2 MB |
| Time per page | 140 ms | 128 ms |
| Return to top | 3,438 ms | 3,471 ms |
| First 100 transcript cues | 42 ms | 42 ms |
| Requests per second | 23 | 22 |
| Local search p95 | 159.9 ms | 138.4 ms |
| Movie listing p95 | 23.1 ms | 53.7 ms |
| Home API p95 | 37.0 ms | 45.5 ms |

These runs used a shared developer machine with varying background load. The wall retained roughly 27,000 DOM nodes at the end of the scroll. Reducing rerenders did not bound the node count. The separate title, recommendation and live discovery benchmark suite passed all eight existing budgets after the simulator tests finished.

A second, back-to-back API comparison used the same fixture, dependencies and port with build 400 immediately followed by 401. Both served 22 requests per second. The movie listing slowdown did not repeat (p95 25.4 → 20.5 ms). Home p95 went from 99.0 to 59.1 ms and local search p95 from 152.4 to 140.8 ms, while median search time rose from 79.2 to 82.6 ms. Treat the tail times as observations given the small samples and variable host load. A second candidate scroll measured 3,118 ms of main-thread time and 30.5 MB heap with zero page errors.
