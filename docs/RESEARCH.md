# Research and engineering rationale

**Research date: November 28, 2026.** Baseline: Browser MCP server **2.5.0**, upstream commit [`a51ddc4ee2210b102468a52b114e6f00e5bd206e`](https://github.com/BrowserMCP/mcp/commit/a51ddc4ee2210b102468a52b114e6f00e5bd206e). This document records the evidence and decisions behind a focused fork. [VALIDATION.md](VALIDATION.md) separately records the tested commits, results, and limitations for the snapshot/output release and the native tab audio follow-up.

## Decision

Keep upstream's browser connection and compact command interface. Add **opt-in, revision-aware snapshot deltas**, correct a verified text-serialization defect, and make output limits reliable. These address specific causes of unnecessary output without adding another model, database, inference service, or browser protocol.

The defensible claim is that the fork reduces repeated observation payloads in measured cases while retaining an explicit recovery path. It does not eliminate all context use, establish a universal token-saving percentage, or demonstrate superior completion rates across the web.

## Establish the current baseline first

The [current upstream repository](https://github.com/BrowserMCP/mcp/tree/a51ddc4ee2210b102468a52b114e6f00e5bd206e) contains the server, extension control, protocol, and buildable extension. It uses a daemon and Playwright through a Chromium extension debugger relay. Older indexed `src/context.ts` pages describe a different layout and must not determine this fork's architecture.

The [official command reference](https://browsermcp.io/docs/browser-tool) already documents a single `browser` tool, newline-separated batches, concise action acknowledgments, targeted snapshots, interactive filtering, depth limits, `find`, and bounded text reads. Consequently, those are inherited capabilities rather than improvements invented here. The pinned source's ordinary read limit was 10,000 characters, with a 75,000-character maximum read and an 80,000-character aggregate response limit. This fork changes the ordinary limit to 6,000 and strengthens enforcement.

The [2.x migration guide](https://browsermcp.io/docs/updating) also explains that old pinned or cached server installations can remain active and that server/extension versions must be compatible. An apparent missing feature should be checked against the running version before attributing it to the current project.

## Primary-source precedents

| Source                                                                                                                                                                                                                                               | Verified mechanism                                                                                                 | Design implication                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| [Playwright MCP snapshots](https://playwright.dev/mcp/snapshots)                                                                                                                                                                                     | Subtree and depth controls, contextual `browser_find`, file output, and disabling automatically attached snapshots | Prefer targeted observations and request detail when needed.             |
| [Chrome DevTools MCP tool reference](https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/main/docs/tool-reference.md) and [maintainer skill](https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/main/skills/chrome-devtools/SKILL.md) | Nonverbose snapshots, file output, pagination/filtering, and omitting snapshots from input actions                 | Keep large intermediate results outside the conversation when practical. |
| [agent-browser command reference](https://github.com/vercel-labs/agent-browser/blob/main/skill-data/core/references/commands.md)                                                                                                                     | Explicit snapshot deltas, per-tab/per-option history, revisions, unchanged responses, and full refresh             | Delta correctness requires a known baseline and a recovery command.      |

These mechanisms are established engineering patterns. Their availability does not prove that this implementation improves an agent's total cost or accuracy. A competing tool's feature list is evidence of precedent, not a controlled performance comparison.

## What the scientific literature supports

[Mind2Web, NeurIPS 2023](https://proceedings.neurips.cc/paper_files/paper/2023/file/5950bf290a1570ea401bf98882128160-Paper-Datasets_and_Benchmarks.pdf) describes raw HTML as potentially too large or expensive for direct language-model processing and evaluates filtering candidates before the larger model acts. That supports selective observations in principle. Its learned filtering results do not establish a performance claim for this deterministic serializer or delta format.

[WebArena](https://arxiv.org/abs/2307.13854) evaluates functional task completion in reproducible environments. [BrowserGym](https://arxiv.org/abs/2412.05467) addresses inconsistent web-agent evaluations with standardized observation/action spaces and experiment management. The practical lesson is to measure whether the intended page state was achieved, alongside payload size, rather than treating smaller output as sufficient evidence of improvement.

[Anthropic's MCP engineering analysis](https://www.anthropic.com/research/code-execution-with-mcp) separates tool-definition overhead from intermediate-result overhead and recommends on-demand loading and filtering before results reach the model. This is useful vendor guidance, not an independent browser benchmark. Upstream's existing single-tool and batching design already addresses part of that problem.

## Implemented changes and their limits

### Revision-aware observations

[`snapshot-history.ts`](../packages/mcp/src/commands/snapshot-history.ts) implements `snapshot --delta`; `--full` explicitly refreshes the baseline. A response identifies itself as full, unchanged, delta, or partial when its metadata fits the requested read cap; an extremely small cap instead returns a short truncation notice. Deltas identify their base revision and contain one exact line splice with one-based positioning. If that splice is not smaller than a full response, the implementation sends the full response.

History belongs to the client session and is separated by page identity, document generation, URL, target, interactive mode, depth, and read cap. Navigation and frame replacement invalidate document identity. Comparing URLs alone would be unsafe because reloading the same URL can replace every actionable reference.

The engine commits a baseline only after the whole observation is included in the response. A clipped or omitted observation cannot become a baseline the caller supposedly possesses. History is bounded to 16 views and 300,000 stored characters, with five-minute expiry. These are engineering defaults, not experimentally optimized constants.

One contiguous splice keeps the algorithm simple and linear in observation length. Widely scattered changes can produce a large splice and trigger full fallback. That is an intentional cost/correctness tradeoff. The server still captures the underlying snapshot; this feature reduces returned context, not necessarily DOM collection time or browser transport work.

### Correct text handling

Playwright's snapshot representation can contain string children. The old renderer treated every child as a node object, allowing string indices to become meaningless output attributes. [`snapshot.ts`](../packages/mcp/src/commands/snapshot.ts) now normalizes these children into text nodes before rendering, searching, or filtering. The regression tests include Unicode and iframe references. This corrects an actual representation mismatch; it is distinct from delta compression.

### Enforceable output budgets

[`output.ts`](../packages/mcp/src/commands/output.ts) bounds read output including truncation notices and preserves complete surrogate pairs when cutting text. The [command engine](../packages/mcp/src/commands/engine.ts) reserves room for action/error status so oversized reads do not erase later execution results. The smaller default read budget encourages scoping; callers retain explicit `--max` control within the existing ceiling.

The fork adds no new model-facing tool. Delta flags extend an existing command. Page content remains untrusted input; fewer characters do not constitute a prompt-injection defense or a new filesystem security boundary.

## Measured evidence

### Native tab audio control

The first fork version did not implement tab muting. The follow-up adds
`tab mute [<tabId>]` and `tab unmute [<tabId>]` through the existing browser
command and relay. The [official Chrome Tabs API](https://developer.chrome.com/docs/extensions/reference/api/tabs)
defines `tabs.update(tabId, {muted})` and `mutedInfo.muted`; the latter represents
native tab sound suppression and the muted audio indicator. It covers the tab,
including embedded players and Web Audio, without modifying media elements.

Chrome's [site sound settings](https://developer.chrome.com/docs/extensions/reference/api/contentSettings)
are a separate scope. This implementation does not request `contentSettings`
or change site sound preferences. It sets a boolean rather than toggling, checks
the returned native state, retains pairing/Stop/exposure guards, and reports a
small acknowledgement. Older extensions fail with update guidance through an
additive relay capability. The native extension smoke checks in
[VALIDATION.md](VALIDATION.md) are the evidence for this feature; the earlier
snapshot benchmark and its CI run did not validate muting.

### Snapshot payload measurements

The committed [synthetic report](benchmarks/synthetic-observations.json) uses a deterministic 80-row ARIA-like fixture. It executes the serializer and snapshot-history functions without launching a browser or calling a model. Values below are **UTF-16 code units**, as counted by JavaScript `string.length`; the JSON also records UTF-8 bytes and fixture/output hashes.

| Scenario                                                              | Ordinary or before | Improved or after |
| --------------------------------------------------------------------- | -----------------: | ----------------: |
| Raw-string mismatch versus normalized strings                         |             31,790 |            20,896 |
| Ten unchanged observations, including the initial full delta baseline |            208,960 |            21,352 |
| One status-line change                                                |             20,899 |               147 |
| Explicit full refresh after that change                               |             20,899 |            20,941 |
| Full fallback after broad changes                                     |             29,620 |            29,662 |

The unchanged sequence reduces payload characters by **89.78%** in this deliberately favorable fixture. Full refresh and fallback each add 42 characters. The serializer comparison reproduces the old mismatch at the renderer boundary rather than running the upstream server binary. These measurements exclude command acknowledgments, MCP JSON framing, tool schemas, latency, and task success. They are not token counts.

The separate [real-browser benchmark](../packages/mcp/src/commands/lean-benchmark.test.ts) measures complete returned command-engine text and checks exact delta reconstruction, same-label element replacement, same-URL reload, session/filter isolation, and partial-response recovery. Its [recorded results](benchmarks/controlled-observations.json) show 233,960 versus 24,121 UTF-16 units for ten unchanged observations, including the initial baseline: 89.69% less response text. This compares the fork's ordinary corrected snapshot path against its delta path using the same complete view and `--max all`; it is not an upstream-versus-fork task benchmark. Full fallback costs 50 extra units in this browser fixture. These results include command acknowledgments and must be evaluated separately from the synthetic payload measurements above.

## Reproduce and interpret validation

From the repository root, using Node.js 24 and the repository's pnpm version:

```sh
pnpm install --frozen-lockfile
BROWSER_MCP_SYNTHETIC_BENCHMARK_PATH="$PWD/docs/benchmarks/synthetic-observations.json" \
  pnpm --filter @browsermcp/mcp exec vitest run src/commands/lean-output-benchmark.test.ts
pnpm --filter @browsermcp/mcp exec playwright-core install chromium
BROWSER_MCP_BENCHMARK_PATH="$PWD/test-results/controlled-observations.json" \
  pnpm --filter @browsermcp/mcp exec vitest run src/commands/lean-benchmark.test.ts
pnpm smoke
```

The synthetic test, targeted typecheck/lint, and extension/server build stages passed locally. Browser execution encountered two environmental barriers: the pinned Chrome download returned HTTP 403; an official Debian Chromium 156 alternative was obtained, but the execution sandbox denied Chromium's required socket operation. No successful browser run is inferred from the local builds. A test-only `PLAYWRIGHT_CHROMIUM_EXECUTABLE` override supports explicit alternate-browser runs without changing defaults. The preceding snapshot/output GitHub Actions run used pinned Chrome for Testing 158.0.8127.18 and passed 330 tests plus all 20 extension smoke checks; seven existing opt-in headed experiments were skipped. [VALIDATION.md](VALIDATION.md) contains that exact tested commit and the separate native tab audio follow-up evidence.

For a later effectiveness claim, compare upstream and fork on the same tasks, model version, prompts, environment, and call limits. Record functional completion, wrong-element actions, stale-reference recovery, observation tokens using a named tokenizer, total tokens, calls, latency, and full refreshes. Payload reduction should be accepted only alongside satisfactory task behavior.

## Deliberately deferred reports

The following current upstream issues are useful leads, but their reports are not proof that this fork reproduces or fixes each underlying cause:

| Issue                                                | Reported concern                                                                      | This fork's position                                                              |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| [#226](https://github.com/BrowserMCP/mcp/issues/226) | Screenshot timeouts under machine load; configurable timeout requested                | Deferred; no claim of a screenshot-timeout fix.                                   |
| [#227](https://github.com/BrowserMCP/mcp/issues/227) | Misleading pairing/install messages during initial state and reconnect timing windows | Deferred; connection-state behavior is outside the observation change.            |
| [#229](https://github.com/BrowserMCP/mcp/issues/229) | A large upload allegedly leaves a session blocked after the client timeout            | Deferred; requires dedicated transport, timeout, and lock-lifecycle reproduction. |

Keeping these separate makes the patch reviewable and prevents an output-efficiency improvement from being presented as a general reliability overhaul. Each deserves a reproducible failing case before a targeted change.
