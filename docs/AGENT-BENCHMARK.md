# Agent benchmark

This benchmark asks whether an agent can finish browser tasks with snapshot
deltas while preserving task success and reducing the tokens used over the
whole interaction. The agent chooses its actions from actual browser results;
separate checks decide whether the requested outcome was achieved.

## What the 89.7% result means

The existing [controlled observation report](benchmarks/controlled-observations-lean2.json)
measured ten snapshots of an unchanged, 80-row fixture. Ordinary responses
totaled 233,960 JavaScript UTF-16 code units; delta responses totaled 24,121,
including the first full baseline. That is an 89.6901% reduction for that
scenario. Repeated unchanged observations deliberately favor deltas.

Those measurements establish a reduction in returned text. They do not measure
model tokens, successful tasks, latency, or monetary savings. The new benchmark
keeps that distinction: it runs an agent loop and counts provider-reported
usage over the complete episode, including its conversation history and
recovery attempts.

## Scope and comparison

The two arms use the same repository revision, tool schema, system prompt,
model configuration, task instance, and limits:

| Arm     | Snapshot policy                                                                    |
| ------- | ---------------------------------------------------------------------------------- |
| `full`  | Ordinary full snapshots.                                                           |
| `delta` | Snapshot deltas, with a full initial baseline and explicit full refresh available. |

The runner applies the policy to parsed snapshot commands. It does not apply a
string replacement to arbitrary command arguments. Both arms can request a
full refresh and use the same other permitted commands. The default read
budget is `--max all` in both arms so the comparison measures delta delivery
without introducing different clipping policies. `all` means the engine's
75,000-code-unit read ceiling; the 80,000-code-unit aggregate response limit
also applies. A partial snapshot is not a complete baseline.

Each model request receives the conversation so far. The runner does not
silently reconstruct a full snapshot for the delta arm or supply an oracle's
next action. Extra reads, repeated snapshots, errors, and full-refresh recovery
remain in the history and count toward usage.

The browser path is the production `createCommandEngine` with the repository's
`LaunchedBackend`, operating a real Chromium browser on local fixtures. This
is a command-engine/browser benchmark. It does **not** pass through MCP stdio,
the daemon relay, extension pairing, or the user's Chrome profile. It therefore
does not validate extension-specific behavior, native tab muting, or
authenticated production sites. The separate [extension smoke tests and
validation record](VALIDATION.md) cover their own explicitly described scope.

This is also not a comparison with an old upstream build: both arms use the
same fork revision. Their difference isolates snapshot policy rather than
combining it with changes to tools, serializers, or protocol versions.

## Run it

Use the repository's Node and pnpm versions and install the pinned dependencies
and Playwright Chromium first:

```sh
pnpm install --frozen-lockfile
pnpm --filter @browsermcp/mcp exec playwright-core install chromium
pnpm bench:build
pnpm bench --list
```

Set `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` in your shell or secret manager. Keep
credentials out of commands, reports, and version control. Select the model
explicitly; no provider price list or model choice is inferred.
An OpenAI-compatible endpoint on loopback can run without an API key.

```sh
pnpm bench --provider anthropic --model MODEL --repeats 3 --seed 42 --output test-results/agent-benchmark
```

Or use the OpenAI-compatible provider:

```sh
pnpm bench --provider openai --model MODEL --repeats 3 --seed 42 --output test-results/agent-benchmark
```

Replace `MODEL` with a model available to the chosen account. Use a separate
output directory for each study. Run `pnpm bench --help` for the implemented
task filters and budgets. Inspect the task list and select a small first run
before expanding the study.

Inspect the paired schedule without contacting a model:

```sh
pnpm bench --provider anthropic --model MODEL --repeats 3 --seed 42 --plan
```

The default seven tasks with three repetitions produce 21 full/delta pairs,
or 42 episodes. This is a pilot-sized study. The report can remain
inconclusive even when every observed episode succeeds.

### Options that affect interpretation

| Option                                      | Meaning                                                                                                                                                                                        |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--endpoint URL`                            | Full provider API URL. HTTPS is required except on loopback. Keep credentials in the environment.                                                                                              |
| `--temperature N`                           | Optional provider sampling setting; omitted by default for models that do not support it.                                                                                                      |
| `--snapshot-max all\|N`                     | Common default snapshot read budget for both arms; an explicit per-command budget is still respected.                                                                                          |
| `--context-reset-after N`                   | Drop history once at the end of the turn reaching N tool calls; retain browser state and the engine's delta cache. Run this recovery experiment separately from the normal full-history study. |
| `--prices FILE`                             | Explicit provider prices used to estimate cost from measured usage. Missing prices leave cost unknown.                                                                                         |
| `--max-turns`, `--max-tool-calls`           | Limits on the agent's interaction loop.                                                                                                                                                        |
| `--max-input-tokens`, `--max-output-tokens` | Cumulative provider-usage stop thresholds, checked between requests.                                                                                                                           |
| `--max-response-tokens`                     | Maximum generated tokens requested from the provider per response.                                                                                                                             |
| `--max-wall-ms`, `--max-tool-ms`            | Episode-loop and individual tool-call time limits. Browser setup is recorded separately.                                                                                                       |

Input usage is known after a provider response. A request can therefore take
the cumulative input total past its threshold; this is not an exact prepaid
token or dollar cap. Output requests are also constrained by the remaining
output allowance. All returned usage stays in the report.

A price file has numeric `inputUsdPerMillion` and `outputUsdPerMillion` fields.
Add `cacheReadUsdPerMillion` and `cacheWriteUsdPerMillion` when the endpoint
reports those categories. Cached-token rates are not inferred from ordinary
input rates. Use the prices applicable to the endpoint, model, and run date;
the repository supplies no assumed price schedule.

Live runs make billable model requests when using a paid endpoint. Listing
tasks, building the runner, and running its scripted or fake-provider checks
do not supply a real-agent result. CI does not automatically launch paid model
trials.

## Experimental protocol

Every task/repetition pair shares its task data between the two arms. Each arm
starts with fresh browser and application state and a new conversation. A
seeded schedule randomizes which arm goes first; the report retains enough
configuration to identify the comparison.

Keep the same model, endpoint, model settings, tool schema, prompt, browser
version, and limits for both arms. A seed controls the fixture and schedule;
it does not make a hosted model deterministic. Model aliases and provider
infrastructure can change. Record the exact run configuration and repository
revision when sharing results.

The agent is limited to the benchmark's browser command allowlist. It cannot
use `eval`, direct CDP, arbitrary network requests, or local files to inspect
the grader or alter application state outside the UI. Grader checks are not
returned to the model during the episode.

Tasks are intentionally varied rather than copies of the unchanged-snapshot
microbenchmark. Fixtures exercise state changes and information retrieval so
that an agent must decide when to observe, act, verify, or recover. They are
local and resettable to reduce unrelated website drift.

| Task         | Workflow and independent check                                                                                    |
| ------------ | ----------------------------------------------------------------------------------------------------------------- |
| `form`       | Conditional fields, a review step, and one confirmed request with the requested field values.                     |
| `inventory`  | Select the requested asset among 80 rows; update it once and preserve every other asset.                          |
| `navigation` | Find the delivered Toronto Blue lamp order across pages; return it once and leave the Vancouver distractor alone. |
| `async-job`  | Start one job, wait for completion, and acknowledge the code for that job.                                        |
| `rekey`      | Refresh a queue that replaces controls; approve only the requested invoice with its current code.                 |
| `reload`     | Save a draft, reload afterwards, and confirm the persisted contact using the newly displayed verification code.   |
| `recovery`   | Recover from a stale-edit conflict, apply the requested changes, and preserve the concurrently updated severity.  |

## How outcomes are graded

The agent's final answer ends its attempt; saying "done" does not establish
success. Every current task has a grader that checks saved application state
and relevant events. Checks run separately from the agent's browser
observations. Ground truth and graders live in the fixture-server process;
they are not served through a grader or reset endpoint.

Scripted fixture tests establish that a task is solvable and that its grader
accepts the correct outcome. Negative tests establish that doing nothing or
producing the wrong outcome fails. These tests validate the harness. They are
not model-performance measurements, and their results must remain separate
from live-agent reports.

Treat timeouts, exceeded budgets, provider errors, and browser errors as
visible outcomes. Do not remove a failed attempt because its partner passed.
If an infrastructure incident requires a rerun, retain the original artifacts
and identify the rerun instead of replacing a failure with an unmarked retry.

## Read the results

The output directory contains:

| Artifact         | Contents                                                                                                                               |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest.json`  | Experiment configuration, planned pairs, and provenance.                                                                               |
| `trials.jsonl`   | A result per attempted episode, including termination, usage, and independent grade.                                                   |
| `traces/*.jsonl` | The goal and common tool/prompt, model replies, original and executed commands, returned text, timings, errors, and any context reset. |
| `report.json`    | Machine-readable aggregate and paired comparison.                                                                                      |
| `report.md`      | Human-readable counts, measurements, uncertainty, evidence checks, and limits.                                                         |

The traces preserve requested commands as well as the policy-adjusted commands
so a reviewer can verify what changed between arms. They contain the local
fixture data sent to the model. Provider authorization headers and API keys
are not report fields.

Start with independently graded success and paired outcomes. A smaller output
is useful only when the agent still achieves the goal. Inspect tasks where
full succeeds and delta fails, along with the commands and results leading to
the difference.

Provider usage and text sizes answer different questions:

| Measurement                | Interpretation                                                                                      |
| -------------------------- | --------------------------------------------------------------------------------------------------- |
| Input tokens               | Provider-reported request usage across the episode, including history sent on later turns.          |
| Output tokens              | Provider-reported generated-token usage across the episode.                                         |
| Cached-input detail        | Reported separately where available; its provider-specific meaning matters when estimating cost.    |
| Tool-response text         | UTF-16 code units in the summary and UTF-8 bytes in episode results; neither is a tokenizer count.  |
| Model turns and tool calls | Work the agent needed to complete or abandon the task.                                              |
| Errors and full refreshes  | The recovery work that a text-only measurement misses.                                              |
| Wall time                  | Observed episode duration in this runtime, affected by both browser work and model service latency. |

Missing usage must be reported as unavailable, not zero. Do not estimate tokens
by dividing characters by four. Do not add cached or reasoning subcategories
to provider totals if those totals already include them. Monetary comparisons
require the applicable provider's current prices and cache rules; this
benchmark does not invent prices.

Compare efficiency alongside success. An attempt that gives up immediately
can be cheap and unsuccessful. Cost per completed task should account for
failed attempts as well as successful ones. Comparing only pairs where both
arms succeed can help diagnose overhead, but excludes the reliability cost
and should be labeled as a secondary analysis.

Few tasks with a few repetitions provide a useful pilot, not a general web
agent ranking or proof of equivalent reliability. Report per-task counts,
paired wins/losses, uncertainty, and the sample size. Repetitions of one
template are not independent evidence about many different workflows. A
formal noninferiority claim needs a prespecified acceptable loss in success
rate and sufficient data for an appropriate paired analysis.

The reporter defaults to a five-percentage-point noninferiority margin, at
least 20 complete pairs, and at least five task families. These sample counts
are screening guardrails, not a power analysis. It reports a bootstrap over
whole task families and a marginal success-interval sensitivity check. The
latter prevents a small, all-pass sample from being interpreted as zero
uncertainty. Read the report's evidence-check reasons before interpreting its
verdict, and retain the distinction between this controlled fixture suite and
performance on unseen websites.

## Evidence status

The presence of this harness, passing unit tests, or a successful scripted
browser run does not establish a live-agent result. Only a report generated
with a real model and the declared browser backend can support that claim.
If credentials or Chromium are unavailable, report the blocked live run
explicitly and preserve the distinction between implementation validation and
agent-performance measurement. Do not substitute the historical upstream
tool-set evaluation in `packages/mcp/eval/RESULTS.md` for a full-versus-delta
trial on this implementation.

## Methodological references

- [BrowserGym task interface](https://github.com/ServiceNow/BrowserGym/blob/main/browsergym/core/src/browsergym/core/task.py): seeded task construction, setup, independent validation, and teardown.
- [WorkArena live demo](https://github.com/ServiceNow/WorkArena#live-demo): distinguishes oracle/scripted demonstrations from evaluating an agent through environment actions.
- [WebArena evaluators](https://github.com/web-arena-x/webarena/blob/main/evaluation_harness/evaluators.py): functional checks and answer evaluation rather than requiring a single reference action sequence.
- [AgentLab reproducibility](https://github.com/ServiceNow/AgentLab#-reproducibility): documents software, model, website, and stochasticity changes, and records versions and commit information.

These references inform the protocol. Running these local fixtures is not a
WebArena, WorkArena, or BrowserGym leaderboard evaluation.
