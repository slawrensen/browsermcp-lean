# Validation record

This is an independent Browser MCP fork based on upstream commit
`a51ddc4ee2210b102468a52b114e6f00e5bd206e` (server 2.5.0).

## Native tab audio follow-up

The first release did not implement or validate muting. Server
`2.5.0-lean.2` and extension `2.2.4` add native per-tab mute/unmute.

The [native audio CI run](https://github.com/slawrensen/browsermcp-lean/actions/runs/46201069820)
passed at code commit `300aae2f249ab6c647c836ed7f9e88537f4f8c04`:

| Gate                                     | Result                                                   |
| ---------------------------------------- | -------------------------------------------------------- |
| Lint, formatting, all package typechecks | Passed                                                   |
| MCP suite                                | 260 passed; 7 existing opt-in headed experiments skipped |
| Extension core                           | 114 passed                                               |
| Extension identity                       | 1 passed                                                 |
| Total automated tests                    | 375 passed; 7 skipped                                    |
| Production build                         | Passed                                                   |
| Real extension smoke suite               | 21/21 passed                                             |

The downloaded [native state evidence](validation/native-tab-audio.json)
contains **16 observations and 87 passing assertions**, collected through the
real extension in Chrome for Testing **158.0.8127.18** on Linux x64 with Node
**24.22.3**. It checks actual `chrome.tabs` native state, separately from the
MCP command's acknowledgement. The coverage includes:

- Selected-tab mute/unmute, repeated idempotent commands and persistence through
  a page reload.
- An explicit, unclaimed same-origin target while the other tab remains
  unmuted, with focus, selection, grouping and attachment unchanged.
- Native changes outside the MCP command path reflected in `tab list`.
- Pairing, Stop and other-app ownership denials without a native mutation.
- Explicit adoption followed immediately by mute in one batch, then unmute and
  restoration of the original selections and owners.

The unit tests also exercise API/readback failures, target-specific locking,
unrelated page/dialog state, stale ownership and update guidance for an older
extension. A state-order regression failed before fixing the adoption race:
`groupTab` now sends ownership state before returning its RPC response.

The [validation artifact](https://github.com/slawrensen/browsermcp-lean/actions/runs/46201069820/artifacts/15285762222)
was downloaded and its ZIP SHA-256 verified as
`d32200bfb208f763c58a767fbe59898833967be3760a9fea680bf2a94a2dad33`.
Its native observations are preserved above with JSON formatting normalized;
the parsed data is identical to the artifact. The accompanying
[snapshot benchmark](benchmarks/controlled-observations-lean2.json) records the
new runtime version and reproduces the preceding release's output measurements.
A following documentation-only commit records these results without changing
the tested code.

This is native tab-state validation in a real Chromium process. It does not
include an acoustic recording, audio-device measurement or visual tab-strip
screenshot assertion. The Chrome API defines the muted indicator from this
native state. The feature does not edit Chrome's stored site sound preference.

## What is measured

The committed [synthetic report](benchmarks/synthetic-observations.json) measures
rendered snapshot payloads with deterministic input. It counts JavaScript UTF-16
code units and UTF-8 bytes. It does not count model tokens, run a browser, or
measure an agent's task success. The first full baseline and forced refresh
overhead are included in the corresponding scenarios.

The real-browser benchmark is `lean-benchmark.test.ts`. CI writes its separate
report to `test-results/controlled-observations.json` and uploads it as an
artifact. That report measures complete MCP text responses, including status
lines, and records the browser version and fixture hash.

## Local environment

- Node 24.22.3; pnpm 12.9.1; dependencies installed from the committed lockfile.
- Pure snapshot, output-budget and deterministic capture-race regressions ran
  locally. The complete CI counts are recorded below.
- Extension and server compile locally.
- Playwright's pinned Chromium download was unavailable here (HTTP 403).
- An official signed Debian Chromium 156 package was downloaded and extracted;
  its executable and shared libraries were valid, but an actual browser launch
  failed with `socket() failed: Operation not permitted (1)` in the execution
  environment. No OS restrictions were changed.
- Therefore a local build or synthetic report is **not** proof that the actual
  extension or browser workflow passed. The GitHub Actions browser checks are
  the corresponding validation gate.

## CI gates

The fork's CI runs lint, formatting, typechecking, all package tests, a production
build and the upstream extension smoke test. It uses Playwright's pinned
Chromium by default; `PLAYWRIGHT_CHROMIUM_EXECUTABLE` is an explicit test-only
override for developers, never a production setting.

The preceding snapshot/output [full CI run](https://github.com/slawrensen/browsermcp-lean/actions/runs/46197546110)
passed at code commit `b72cb209568249d55503470a9aeefa255b5cdb7a`:

| Gate                                     | Result                                          |
| ---------------------------------------- | ----------------------------------------------- |
| Lint, formatting, all package typechecks | Passed                                          |
| MCP suite                                | 228 passed; 7 opt-in headed experiments skipped |
| Extension core                           | 101 passed                                      |
| Extension identity                       | 1 passed                                        |
| Total tests                              | 330 passed; 7 skipped                           |
| Production build                         | Passed                                          |
| Complete extension smoke suite           | 20/20 passed                                    |

The seven upstream experiments require `BROWSER_MCP_HEADED_TESTS=1`; they are
not newly skipped fork regressions. CI used Chrome for Testing **158.0.8127.18**,
Playwright **1.65.0**, Node **24.22.3**, Linux x64. The previously blocked real
browser delta and benchmark tests all ran successfully there.

The [benchmark artifact](https://github.com/slawrensen/browsermcp-lean/actions/runs/46197546110/artifacts/15283773641)
was downloaded and its ZIP SHA-256 verified as
`c1e5c1a83bfbcb3e102fadce2f32439bae9d7bd82a788dc573ad27dace9c1da4`.
Its JSON is preserved in [controlled-observations.json](benchmarks/controlled-observations.json).

This run includes the final `get url`, `get title`, `get attr`, and unmatched
`find` read-budget fixes and their browser regression. The preceding
[CI run](https://github.com/slawrensen/browsermcp-lean/actions/runs/46196965050)
also passed at commit `3bbd2cae7d3fda98696a4607692b0d78529eddaa`; both runs
produced byte-identical benchmark JSON. A following documentation-only commit
records these results without changing the tested code.

## Meaningful regression coverage

- Plain-string accessibility children render as text, retain Unicode and remain
  searchable; two new cases fail on the original upstream serializer.
- Delta reconstruction covers insertion, deletion, reordering, changed refs,
  Unicode, full fallback and forced refresh.
- Cache identity separates clients, page objects, document generations, targets,
  interactive filters, depth and budget. LRU count, stored-character and age
  limits are exercised.
- Truncated or omitted observations do not advance a complete baseline. Partial
  invalidation is deferred until delivery. Two snapshots in a batch can use the
  first fully included observation.
- Main-frame and iframe navigation during capture are rejected; navigation
  between preparation and delivery prevents baseline adoption.
- For reads supporting `--max`, headers and notices count toward that cap.
  Administrative listings and help use the aggregate response cap. Status, errors,
  page trailers and omission notices stay within the 80,000-unit text ceiling.
- Oversized command batches are rejected before effects; late output from an
  abandoned step cannot commit a baseline.

## Limits of the evidence

No model-vs-model trial, WebArena run, user-profile session or authenticated
production workflow has been performed as part of these controlled tests.
Character savings are not tokenizer measurements or proof of better end-to-end
task completion. Host-side truncation, lost MCP responses and conversation
compaction still require `snapshot --delta --full` recovery.
