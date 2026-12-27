# Large library performance after build 401

The baseline is commit `ffb19f2`. Tests used synthetic content and the existing release budgets. These are developer machine measurements, not production telemetry.

## Saved videos

The saved-video wall and movie poster wall use different layouts. The former now reserves rows in the document grid and only mounts the viewport, overscan, keyboard entry points and neighbors of the focused item. Small collections still render directly. The benchmark waits for 30 actual cursor advances after the initial 60 items. It checks that the final page renders and that returning to the first item succeeds. The guard fails below 1,860 loaded items, above 240 mounted cards or above 6,000 document elements at the sampled page boundaries.

| 1,536 × 960 browser | [401](mobile-web-401.md) | Candidate |
| --- | ---: | ---: |
| Mounted cards after return | 1,864 | 50 |
| Document elements after return | 26,834 | 2,576 |
| Heap after return | 30.2 MB | 11.3 MB |
| Main-thread work | 3,363 ms | 964 ms |
| Mean page-ready time | 128 ms | 135 ms |
| Scripted return | 3,471 ms | 3,728 ms |

At the sampled boundaries the candidate peaked at 64 cards and 2,682 elements, including content outside the grid. The browser reported no page errors. Page-ready time includes instrumentation. The return moves 600 pixels per animation frame, so reserved caption height affects duration. This run demonstrates lower allocation and rendering cost, with no claim of faster wall-clock scrolling.

A second back-to-back run used an isolated 401 frontend build and the candidate against the same data. Document elements fell from 26,822 to 2,408, heap from 30.3 to 11.3 MB and main-thread work from 3,534 to 1,054 ms. Mean page-ready time was 129 versus 120 ms. The return took 3,496 versus 3,652 ms. Neither run reported a page error.

## Offline music

Separating shared storage and shell preparation from download and format checks keeps the standalone entry small. The existing production build verifies all static entry dependencies.

| Entry | 401 gzip bytes | Candidate | Budget | Remaining |
| --- | ---: | ---: | ---: | ---: |
| Offline music | 82,233 | 80,137 | 82,237 | 2,100 |
| Main | 348,675 | 347,395 | 354,407 | 7,012 |

## Local search

The search service ranks row IDs before reading full-text content, constrains visibility joins to the candidate pool and fills deferred transcript metadata for the final results in a batch. Repeated tokens retain their counts. No migration or access policy change is required.

| HTTP workload | 401 p50 / p95 | Candidate p50 / p95 |
| --- | ---: | ---: |
| Six members, mixed requests, 60 seconds | 701.0 / 1,591.6 ms | 56.6 / 112.6 ms |
| Matched query pairs, 96 per version | 236.6 / 664.4 ms | 58.1 / 127.5 ms |

The mixed runs produced 47 and 51 local searches respectively, at 21 and 23 overall requests per second. The candidate used one additional SQL statement at peak for the batched result fetch. Earlier 401 runs measured 79.9–82.6 ms medians. Host load and query mix vary substantially, so the largest observed speedup should not be extrapolated.

For the matched run, start both versions of `scripts/perf/serve.py` on separate copies of the same seeded household. Sign in as the synthetic owner, warm each of the eight queries from `scripts/perf/load.py`, shuffle 12 copies of that list with Python seed 408 and alternate which server receives each pair first. Compare the entire parsed JSON response. All 96 pairs matched, including order.

## Movie wall and issue #408

The poster grid memoizes unchanged cells and updates image priority separately from controls and menus. The original 4× CPU gate still requires a median of at most two long tasks. A fresh 401 run recorded 1, 1, 1. Four independent candidate repetitions recorded zero in all 12 samples, each at 60 median fps over 20 viewport heights. The earlier failure involved high host load. Passing samples cannot guarantee immunity to scheduling stalls.

Separate diagnostic replays with Chromium tracing during concurrent unit suites hit the unchanged 90-second timeout on both builds. Both captured two complete samples first. The candidate recorded zero then three long tasks. Chromium frame commits occupied 332 of 340 ms, 250 of 257 ms and 237 of 243 ms respectively. These are inclusive renderer timings. They identify a bottleneck under contention but cannot establish the cause of the original historical samples. Keep tracing and uninstrumented pass/fail runs separate.

## Reproduction

Use a new temporary directory for the household fixture. Keep the synthetic seed output private.

```sh
mise exec -- make frontend-build
mise exec -- backend/.venv/bin/python scripts/perf/audit_household.py --ui-only --out "$RESULTS_DIR"
mise exec -- backend/.venv/bin/python scripts/perf/seed_household.py "$DATA_DIR"
mise exec -- backend/.venv/bin/python scripts/perf/load.py "$DATA_DIR" --seconds 60 --ui
cd frontend
../scripts/with-lock.sh /tmp/lumina-perf.lock 1800 mise exec -- npx playwright test -c playwright.realstack.config.ts --project=perf --workers=1 --repeat-each=4 --grep 'scripted fling on the movies wall at 4x CPU'
```
