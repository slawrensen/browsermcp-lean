# Browser MCP Lean

An independent [Browser MCP](https://github.com/BrowserMCP/mcp) fork that reduces
repeated browser observations while preserving exact text and actionable refs.
It keeps upstream's single `browser` tool, batched commands, existing signed-in
Chromium sessions, local pairing, and visible agent tabs.

**New:** corrected text serialization, opt-in snapshot deltas, strict output
budgets, and native per-tab mute/unmute. No extra runtime dependency,
summarization model, service, or MCP tool.

Based on upstream `a51ddc4ee2210b102468a52b114e6f00e5bd206e` / server **2.5.0**.
Fork server version: **2.5.0-lean.2**; fork extension: **2.2.4**. This project is not the official Browser
MCP distribution. See [modification notice](FORK-NOTICE.md),
[research](docs/RESEARCH.md), and [validation](docs/VALIDATION.md).

## What changes

| Area                                   | Upstream at the pinned commit                          | This fork                                                           |
| -------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------- |
| Plain-string accessibility children    | Can expand into `undefined [0=D]…`; `find` misses them | Normalize once before rendering, searching and filtering            |
| Repeated observations                  | Full selected snapshot on every read                   | `snapshot --delta`: full baseline, exact line splice, or unchanged  |
| Context recovery                       | Ordinary fresh snapshot                                | `snapshot --delta --full` explicitly replaces the baseline          |
| Native tab audio                       | No mute/unmute command                                 | `tab mute [<id>]`, `tab unmute [<id>]`, and observed mute state     |
| Default page read with `--max` support | 10,000 characters                                      | 6,000 UTF-16 units, including notices and snapshot metadata         |
| Whole response                         | Read budget with a fixed status reserve                | All text bounded to 80,000 units, including errors and status lines |
| Oversized batches                      | No explicit command-count ceiling                      | At most 64 commands and 262,144 input units; reject before effects  |
| Coexistence                            | Upstream state and default ports                       | Dedicated launcher, state directory, port and extension identity    |

Upstream already provides action-only acknowledgements, targeted reads,
interactive/scoped/depth-limited snapshots, tab groups and multiple profiles.
Those remain upstream features.

## Install from this fork

Build requirements: **Node.js 24+**, **pnpm 12.9.1** (declared by the repository),
and Chrome, Edge, Brave or another Chromium browser.

```sh
git clone https://github.com/slawrensen/browsermcp-lean.git
cd browsermcp-lean
pnpm install --frozen-lockfile
pnpm build
```

1. Open `chrome://extensions`, enable Developer mode and choose **Load unpacked**.
   Select `apps/extension/.output/chrome-mv3`. The extension is **Browser MCP Lean**
   with its own green browser icon.
2. Open its popup, click **Settings**, set **Server port** to **9013** and save.
3. Add the MCP server using the **isolated launcher** below. Use an absolute path
   on your computer.
4. Restart the AI app. On first connection, compare its six-digit pairing code
   with the extension popup and click **Allow**. The existing Stop/Resume
   controls still apply.

Generic MCP configuration:

```json
{
  "mcpServers": {
    "browsermcp-lean": {
      "command": "node",
      "args": ["/absolute/path/browsermcp-lean/scripts/lean.mjs"]
    }
  }
}
```

Windows path example:

```json
{
  "mcpServers": {
    "browsermcp-lean": {
      "command": "node",
      "args": ["C:\\src\\browsermcp-lean\\scripts\\lean.mjs"]
    }
  }
}
```

Claude Code command:

```sh
claude mcp add --scope user browsermcp-lean -- node "/absolute/path/browsermcp-lean/scripts/lean.mjs"
```

Use `scripts/lean.mjs`, **not** the upstream npm command or raw `dist/index.js`.
The launcher defaults to `~/.browsermcp-lean` and port `9013`; this prevents an
already-running upstream daemon from silently serving the fork's client.
`BROWSER_MCP_HOME` and `--port` remain explicit overrides. If changing the port,
set the extension to the same value.

The fork's extension ID is `pmapbgfjjndiedcmigignjkbcpgnjngm`. Its public key is
checked against the server allowlist in a test. No private signing key is
distributed. Upstream's store or self-built extension can remain installed when
using its own separate server; connect only one extension per profile to each
daemon to avoid duplicate browser listings.

## Native tab mute and unmute

These commands use Chrome's native tab audio state, including its muted tab
indicator. They affect the entire selected tab, including embedded players and
Web Audio; they do not depend on finding an HTML audio or video element.

```text
tab mute
tab unmute
```

Without an ID, the target is this MCP session's current tab. To control another
tab without switching the current tab or focusing its window, use its ID from
`tab list`:

```text
tab list
tab mute 42
tab unmute 42
```

Replace `42` with the actual tab ID. The commands set a requested state, so
repeating `tab mute` keeps it muted. A short acknowledgement reports the
confirmed native state; `tab list` marks muted tabs. No page snapshot is added.
Directly targeting a tab assigned to another AI app is rejected; deliberately
select it first if you intend to take it over. Pairing, Stop and tab-exposure
rules still apply.

This is **per-tab** muting. Chrome's **Mute site** menu changes a separate
site-wide sound preference. `tab unmute` clears the tab's native mute state;
site sound settings, player volume and system volume remain separate controls.

Update both parts: server **2.5.0-lean.2** and extension **2.2.4**. These commands
return update/reload guidance when an older extension is connected. The newer server
version replaces an already-running `2.5.0-lean.1` daemon through its existing
authenticated lifecycle.

[Validated in real Chrome](docs/VALIDATION.md#native-tab-audio-follow-up): 16
native state observations and 87 passing assertions, within a fully passing
375-test run and 21/21 extension smoke checks.

## Use less context

Agents receive one `browser` tool. Commands are still newline-separated and
prevalidated before any step runs. Prefer known locators and targeted reads:

```text
goto https://example.com
snapshot -i --delta
```

After an interaction, repeat the same view:

```text
snapshot -i --delta
```

An unchanged view returns only a short revision record, plus the normal command
acknowledgement:

```text
[snapshot mode=unchanged revision=1 lines=80]
```

If something changed, the response contains an exact line splice against its
named baseline. `start` is one-based in the previous snapshot body; remove
`delete` lines there and insert the lines prefixed with `+ `.

```text
[snapshot mode=delta revision=2 base=1 lines=80]
@@ start=31 delete=1 insert=1 @@
+ - button "Save changes" [ref=e95]
```

Use `help snapshot` for the wire format. If the prior revision is absent from
the conversation, recover explicitly:

```text
snapshot -i --delta --full
```

Narrow long observations before increasing their cap:

```text
find "Account settings"
snapshot getByRole('main') -i --depth 3 --delta
get text getByRole('status') --max 1000
```

Ordinary `snapshot` keeps its full-output behavior. `--full` alone also requests
a fresh baseline. `--max all` explicitly allows up to 75,000 units; it does not
guarantee that every page fits. A truncated observation identifies itself and
cannot become a complete delta baseline.

The 6,000-unit default applies to page/data reads supporting `--max`.
Administrative listings and help use the aggregate 80,000-unit response cap.

### Correctness rules

- Baselines belong to one client/session, page/document and view. Target,
  interactive mode, depth and budget changes establish separate views.
- Navigation, same-URL reload, iframe navigation, page closure and reattachment
  invalidate the relevant identity. A navigation during capture rejects that
  observation.
- Comparison includes actionable refs. The browser is freshly observed on every
  delta call; this is output suppression, not a stale cached browser read.
- The engine advances history only after including the complete observation in
  its response. If the aggregate budget cannot fit it, it omits the entire
  snapshot and leaves the last delivered baseline intact.
- If a delta would be larger than full output, full output wins.
- History is in memory, limited to 16 views, 300,000 stored UTF-16 units including
  keys, and a five-minute age limit checked on access. No snapshot history is
  persisted to disk.

The server cannot confirm that a client retained a response after network loss,
host-side truncation or context compaction. Revision records and `--full` make
recovery explicit.

## What the measurements mean

The [real-browser benchmark](docs/benchmarks/controlled-observations.json) ran
on Chrome for Testing 158.0.8127.18 with an 80-row inventory fixture. It counts
complete MCP text responses, including command acknowledgements and metadata:

| Scenario                                               | Full snapshot output | Delta output |
| ------------------------------------------------------ | -------------------: | -----------: |
| Ten unchanged observations, including initial baseline |              233,960 |       24,121 |
| One repeat after a complete baseline                   |               23,396 |           75 |
| One status paragraph changes                           |               23,399 |          189 |
| Entire body changes: full fallback                     |               22,509 |       22,559 |

Units are JavaScript UTF-16 code units. Ten unchanged observations use **89.69%
less response text** for this fixture. The fallback's extra 50 units are visible
overhead; a first baseline or changed page is not free. Both modes explicitly
use `--max all` so the comparison covers the same complete view. The full
snapshot column uses this fork's corrected ordinary snapshot path; this is a
comparison of observation modes, not an upstream-versus-fork task benchmark.

The separate [synthetic report](docs/benchmarks/synthetic-observations.json)
isolates serializer and history behavior without a browser. Neither report
counts model tokens or establishes better task success. See
[validation](docs/VALIDATION.md) for CI evidence and the limits of the tests.

## Real agent benchmark

The opt-in [agent benchmark](docs/AGENT-BENCHMARK.md) compares full and delta
snapshots while a live model chooses actions against seven local browser
workflows. Both arms use the same model, prompt, tools, task seed and budgets,
with fresh application state and Chromium profiles. Independent state graders
check the requested result and unintended changes. Provider usage counts the
whole conversation, including errors and explicit full-snapshot recovery.

```sh
pnpm bench:build
pnpm bench --list
pnpm bench --plan --repeats 3 --seed 42
# Set ANTHROPIC_API_KEY in the environment, then select an available model:
pnpm bench --provider anthropic --model MODEL --repeats 3 --seed 42 --output test-results/agent-benchmark
```

An `openai` adapter also accepts OpenAI-compatible chat-completions endpoints.
The default plan contains 21 paired instances / 42 episodes. Runs preserve
raw traces, per-task grades, token usage, timings, paired confidence summaries,
and provenance. Missing usage stays unknown; cost requires explicit prices.
No paid model trial runs automatically in CI.

This exercises the production command engine in real Chromium, without the
extension/relay transport. Scripted fixture checks validate the harness and
remain separate from live-agent results. No live-model success or token-saving
claim is implied by the earlier 89.69% text measurement.

## Development and verification

```sh
pnpm lint
pnpm format
pnpm typecheck
pnpm --filter @browsermcp/mcp exec playwright-core install chromium
pnpm test
pnpm build
pnpm smoke
```

Tests use isolated temporary state and random ports. They do not use the
production launcher or your signed-in profile. An optional
`PLAYWRIGHT_CHROMIUM_EXECUTABLE` can select a developer-installed Chromium for
the test harness and smoke runner; the default remains Playwright's pinned
browser. Record any alternate browser version when reporting results.

To regenerate the synthetic report on macOS/Linux:

```sh
BROWSER_MCP_SYNTHETIC_BENCHMARK_PATH="$PWD/docs/benchmarks/synthetic-observations.json" \
  pnpm --filter @browsermcp/mcp exec vitest run src/commands/lean-output-benchmark.test.ts
```

The browser equivalent uses `BROWSER_MCP_BENCHMARK_PATH` and
`src/commands/lean-benchmark.test.ts`. CI saves that report as the
`browsermcp-lean-validation` artifact.

## Updating

```sh
git pull --ff-only
pnpm install --frozen-lockfile
pnpm build
```

Reload **Browser MCP Lean** in `chrome://extensions` and restart the AI app.
The daemon replaces itself when the connecting server version is newer. For a
same-version local rebuild, close every MCP client using the fork and allow its
ten-minute idle exit before restarting; restarting one app alone can reuse the
old daemon.
Updating upstream's npm package does not update this fork. To incorporate new
upstream commits, fetch `https://github.com/BrowserMCP/mcp.git` into an `upstream`
remote, merge or rebase deliberately, and rerun the same validation gates.

## Scope and security

This patch retains upstream's local transport, pairing, authenticated clients,
extension Origin checks, tab ownership and Stop control. It adds no automatic
action retries. Browser content remains untrusted; a short snapshot is not a
prompt-injection defense or authorization to perform a consequential action.

Reported upstream upload/reconnect/screenshot issues are tracked in
[research](docs/RESEARCH.md); this fork does not claim to fix unreproduced ones.
File access and optional CDP retain upstream's capabilities and associated
client permissions.

## License and provenance

[Apache-2.0](LICENSE). Original attribution and the upstream source history are
retained. See [FORK-NOTICE.md](FORK-NOTICE.md). Internal `@browsermcp/*` package
names are retained for compatibility; the modified server is marked private
and is not published to upstream's npm namespace.

[Original upstream README](docs/UPSTREAM-README.md) is preserved for reference.
Its npm, extension identity and default-port instructions describe upstream;
use this README's installation instructions for Browser MCP Lean.
