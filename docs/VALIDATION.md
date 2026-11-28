# Validation record

This is an independent Browser MCP fork based on upstream commit
`a51ddc4ee2210b102468a52b114e6f00e5bd206e` (server 2.5.0).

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
- Pure snapshot, output-budget and deterministic capture-race regressions run
  locally. Their final counts are recorded below after integration.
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

Final CI result: pending the initial fork run.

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
- Per-read headers and notices count toward `--max`. Aggregate status, errors,
  page trailers and omission notices stay within the 80,000-unit text ceiling.
- Oversized command batches are rejected before effects; late output from an
  abandoned step cannot commit a baseline.

## Limits of the evidence

No model-vs-model trial, WebArena run, user-profile session or authenticated
production workflow has been performed as part of these controlled tests.
Character savings are not tokenizer measurements or proof of better end-to-end
task completion. Host-side truncation, lost MCP responses and conversation
compaction still require `snapshot --delta --full` recovery.
