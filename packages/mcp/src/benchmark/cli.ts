import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { FIXTURE_VERSION, TASKS } from "./fixtures";
import { benchmarkTool, sha256, SYSTEM_PROMPT } from "./policy";
import { validateEndpoint, type Prices, type ProviderName } from "./providers";
import { buildReport, createSchedule, renderReportMarkdown } from "./report";
import { DEFAULT_LIMITS, runTrial, type TrialResult } from "./runner";

const HELP = `Browser MCP Lean real-agent benchmark

Build: pnpm bench:build
Plan:  pnpm bench --plan --repeats 3 --seed 42
Run:   pnpm bench --provider anthropic --model MODEL --repeats 3 --output test-results/agent-benchmark

Options:
  --list                         List the seven controlled task families; no model/browser needed
  --plan                         Print the paired schedule without launching browsers or models
  --provider anthropic|openai     Explicit API adapter (required for live runs)
  --model MODEL                  Explicit tool-capable model ID (required for live runs)
  --endpoint URL                 Full messages or chat/completions URL; no credentials in URL
  --tasks ID,ID                  Subset of task IDs (default: all)
  --repeats N                    Independent seeded pairs per task (default: 3)
  --seed N                       Schedule/fixture seed, uint32 (default: 42)
  --output DIRECTORY             New evidence directory; existing directories are never overwritten
  --snapshot-max all|N           Common snapshot cap (default: all, engine ceiling 75000)
  --context-reset-after N        Optional one-time history-loss stress after N tool calls
  --temperature N               Optional sampling setting, identical for both arms
  --prices FILE                 Explicit USD-per-million input/output/cache prices JSON
  --max-turns N                  Model request limit (default: 25)
  --max-tool-calls N             Tool-call limit (default: 80)
  --max-input-tokens N           Cumulative input threshold, checked between requests (default: 500000)
  --max-output-tokens N          Cumulative output limit (default: 50000)
  --max-response-tokens N        Per-response output limit (default: 4096)
  --max-wall-ms N                Episode time excluding setup/teardown (default: 180000)
  --max-tool-ms N                Per-tool timeout (default: 30000)

Credentials: ANTHROPIC_API_KEY or OPENAI_API_KEY. A key is optional for loopback
OpenAI-compatible endpoints. No automatic retries, paid CI runs, model defaults,
token estimates or hardcoded prices. Requests are real and may incur API charges.
This is a text-only production-command-engine benchmark in isolated Chromium;
the native extension/relay and authenticated user profiles are not exercised.
See docs/AGENT-BENCHMARK.md for protocol, evidence and interpretation.
`;

function integer(
  value: string | undefined,
  fallback: number,
  name: string,
  max = 10_000_000,
) {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max)
    throw new Error(`${name} must be an integer from 1 to ${max}`);
  return parsed;
}

function pricesFrom(file: string | undefined): Prices | undefined {
  if (!file) return undefined;
  const prices = JSON.parse(readFileSync(file, "utf8")) as Record<
    string,
    unknown
  >;
  const keys = [
    "inputUsdPerMillion",
    "outputUsdPerMillion",
    "cacheReadUsdPerMillion",
    "cacheWriteUsdPerMillion",
  ];
  if (
    !prices ||
    typeof prices !== "object" ||
    Array.isArray(prices) ||
    Object.keys(prices).some((key) => !keys.includes(key))
  )
    throw new Error("Invalid prices JSON keys");
  for (const key of keys) {
    const value = prices[key];
    if (value === undefined && key.startsWith("cache")) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
      throw new Error(`Invalid price: ${key}`);
  }
  return prices as Prices;
}

function sourceMetadata() {
  try {
    const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: fileURLToPath(new URL(".", import.meta.url)),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const git = (args: string[]) =>
      execFileSync("git", args, {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    const files = git([
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
    ])
      .split("\0")
      .filter(Boolean)
      .sort();
    const hashes = files
      .filter(
        (file) =>
          existsSync(path.join(root, file)) &&
          statSync(path.join(root, file)).isFile(),
      )
      .map((file) => [file, sha256(readFileSync(path.join(root, file)))]);
    return {
      commit: git(["rev-parse", "HEAD"]).trim(),
      dirty: git(["status", "--porcelain"]).length > 0,
      sourceFilesSha256: sha256(JSON.stringify(hashes)),
    };
  } catch {
    return { commit: null, dirty: null, sourceFilesSha256: null };
  }
}

async function main() {
  const stringOptions = [
    "provider",
    "model",
    "endpoint",
    "tasks",
    "repeats",
    "seed",
    "output",
    "snapshot-max",
    "context-reset-after",
    "temperature",
    "prices",
    "max-turns",
    "max-tool-calls",
    "max-input-tokens",
    "max-output-tokens",
    "max-response-tokens",
    "max-wall-ms",
    "max-tool-ms",
  ];
  const parsed = parseArgs({
    options: {
      ...Object.fromEntries(
        stringOptions.map((key) => [key, { type: "string" as const }]),
      ),
      help: { type: "boolean", short: "h" },
      list: { type: "boolean" },
      plan: { type: "boolean" },
    },
    allowPositionals: false,
  });
  const values = parsed.values as Record<string, string | boolean | undefined>;
  const arg = (name: string) =>
    typeof values[name] === "string" ? (values[name] as string) : undefined;
  if (values.help) {
    console.log(HELP);
    return;
  }
  if (values.list) {
    console.log(
      TASKS.map((task) => `${task.id}\t${task.description}`).join("\n"),
    );
    return;
  }
  const selected = arg("tasks")?.split(",");
  if (
    selected &&
    (selected.some((id) => !TASKS.some((task) => task.id === id)) ||
      new Set(selected).size !== selected.length)
  )
    throw new Error("Unknown or duplicate task ID; use --list");
  const tasks = TASKS.filter((task) => !selected || selected.includes(task.id));
  const repeats = integer(arg("repeats"), 3, "repeats", 10_000);
  const seed = Number(arg("seed") ?? 42);
  const schedule = createSchedule({ tasks, repeats, seed });
  if (values.plan) {
    console.log(
      JSON.stringify(
        { kind: "plan-only", seed, trials: schedule.length, schedule },
        null,
        2,
      ),
    );
    return;
  }
  const provider = arg("provider");
  if (provider !== "anthropic" && provider !== "openai")
    throw new Error("Select --provider anthropic or --provider openai");
  const model = arg("model");
  if (!model?.trim()) throw new Error("A tool-capable --model ID is required");
  const endpoint =
    arg("endpoint") ??
    (provider === "anthropic"
      ? "https://api.anthropic.com/v1/messages"
      : "https://api.openai.com/v1/chat/completions");
  const endpointUrl = validateEndpoint(endpoint);
  const apiKey =
    process.env[
      provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"
    ];
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(
    endpointUrl.hostname,
  );
  if (!apiKey && !(provider === "openai" && local))
    throw new Error(
      `${provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"} is not set; no model calls or browser trials were started`,
    );
  const max = arg("snapshot-max") ?? "all";
  const snapshotMax =
    max === "all" ? "all" : integer(max, 75_000, "snapshot-max", 75_000);
  const contextResetAfter = arg("context-reset-after")
    ? integer(arg("context-reset-after"), 1, "context-reset-after")
    : undefined;
  const temperature =
    arg("temperature") === undefined ? undefined : Number(arg("temperature"));
  if (
    temperature !== undefined &&
    (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)
  )
    throw new Error(
      "temperature must be from 0 to 2 (provider/model support is required)",
    );
  const limits = {
    maxTurns: integer(
      arg("max-turns"),
      DEFAULT_LIMITS.maxTurns,
      "max-turns",
      1000,
    ),
    maxToolCalls: integer(
      arg("max-tool-calls"),
      DEFAULT_LIMITS.maxToolCalls,
      "max-tool-calls",
    ),
    maxInputTokens: integer(
      arg("max-input-tokens"),
      DEFAULT_LIMITS.maxInputTokens,
      "max-input-tokens",
    ),
    maxOutputTokens: integer(
      arg("max-output-tokens"),
      DEFAULT_LIMITS.maxOutputTokens,
      "max-output-tokens",
    ),
    maxWallMs: integer(
      arg("max-wall-ms"),
      DEFAULT_LIMITS.maxWallMs,
      "max-wall-ms",
      3_600_000,
    ),
    maxToolMs: integer(
      arg("max-tool-ms"),
      DEFAULT_LIMITS.maxToolMs,
      "max-tool-ms",
      300_000,
    ),
  };
  const maxOutputTokens = integer(
    arg("max-response-tokens"),
    4096,
    "max-response-tokens",
    128_000,
  );
  const prices = pricesFrom(arg("prices"));
  const createdAt = new Date().toISOString();
  const output = path.resolve(
    arg("output") ??
      `test-results/agent-benchmark-${createdAt.replaceAll(/[:.]/g, "-")}`,
  );
  if (existsSync(output))
    throw new Error(
      "Output directory already exists; choose a new directory to preserve prior evidence",
    );
  const require = createRequire(import.meta.url);
  const packageMetadata = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  );
  const manifest = {
    schemaVersion: 1,
    benchmark: "browsermcp-lean-agent-v1",
    kind: "agent",
    createdAt,
    scope:
      "Same-commit full-vs-delta snapshot ablation through the production command engine and isolated Chromium; no extension/relay or real-user profile",
    source: sourceMetadata(),
    executedBundleSha256: sha256(readFileSync(new URL(import.meta.url))),
    fixtureVersion: FIXTURE_VERSION,
    runtime: {
      packageVersion: packageMetadata.version,
      node: process.version,
      playwright: require("playwright-core/package.json").version,
      platform: process.platform,
      architecture: process.arch,
    },
    provider,
    requestedModel: model,
    endpoint,
    temperature: temperature ?? null,
    maxOutputTokens,
    prices: prices ?? null,
    limits,
    seed,
    repeats,
    snapshotMax,
    contextResetAfter: contextResetAfter ?? null,
    systemPromptSha256: sha256(SYSTEM_PROMPT),
    toolSchemaSha256: sha256(JSON.stringify(benchmarkTool())),
    retries: 0,
    schedule,
  };
  mkdirSync(path.dirname(output), { recursive: true });
  mkdirSync(output);
  mkdirSync(path.join(output, "traces"));
  const writeJson = (file: string, value: unknown) =>
    writeFileSync(
      path.join(output, file),
      `${JSON.stringify(value, null, 2)}\n`,
    );
  writeJson("manifest.json", manifest);
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const trials: TrialResult[] = [];
  try {
    for (const plan of schedule) {
      if (abort.signal.aborted) break;
      const tracePath = path.join(
        output,
        "traces",
        `${String(plan.order).padStart(4, "0")}-${plan.taskId}-${plan.arm}.jsonl`,
      );
      const trial = await runTrial({
        plan,
        provider: {
          provider: provider as ProviderName,
          model,
          endpoint,
          apiKey,
          maxOutputTokens,
          temperature,
        },
        limits,
        snapshotMax,
        prices,
        contextResetAfter,
        signal: abort.signal,
        trace: (event) =>
          appendFileSync(
            tracePath,
            `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`,
          ),
      });
      trials.push(trial);
      appendFileSync(
        path.join(output, "trials.jsonl"),
        `${JSON.stringify(trial)}\n`,
      );
      const report = buildReport(trials, { schedule, seed });
      writeJson("report.json", { ...report, manifest, finished: false });
      writeFileSync(
        path.join(output, "report.md"),
        renderReportMarkdown(report),
      );
      console.log(
        `[${plan.order + 1}/${schedule.length}] ${plan.taskId} ${plan.arm}: ${trial.success ? "PASS" : "FAIL"} (${trial.stopReason}); ${trial.usage.complete ? trial.usage.inputTokens + trial.usage.outputTokens : "unknown"} tokens`,
      );
      if (
        [
          "setup_error",
          "provider_error",
          "cleanup_error",
          "trial_error",
          "interrupted",
          "model_changed",
        ].includes(trial.stopReason)
      )
        break;
    }
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    const report = buildReport(trials, { schedule, seed });
    writeJson("report.json", {
      ...report,
      manifest,
      finished: trials.length === schedule.length,
      finishedAt: new Date().toISOString(),
    });
    writeFileSync(path.join(output, "report.md"), renderReportMarkdown(report));
    console.log(`Evidence: ${output}`);
  }
  // Task failures are data, not a CLI crash. Incomplete infrastructure runs return nonzero.
  if (
    trials.length !== schedule.length ||
    trials.some((trial) =>
      [
        "setup_error",
        "provider_error",
        "cleanup_error",
        "trial_error",
        "interrupted",
        "model_changed",
      ].includes(trial.stopReason),
    )
  )
    process.exitCode = 2;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
