import { performance } from "node:perf_hooks";

import { createCommandEngine } from "@/commands/engine";
import { LaunchedBackend } from "@/commands/testing/launched-backend";
import type { CommandEngine } from "@/contracts";

import {
  startBenchmarkFixture,
  type BenchmarkFixture,
  type FixtureGrade,
} from "./fixtures";
import { applyPolicy, benchmarkTool, sha256, SYSTEM_PROMPT } from "./policy";
import {
  addUsage,
  emptyUsage,
  requestTurn,
  usageCost,
  type HistoryEntry,
  type Observation,
  type Prices,
  type ProviderOptions,
  type TokenUsage,
} from "./providers";
import type { ReportTrial, TrialPlan } from "./report";

export type Limits = {
  maxTurns: number;
  maxToolCalls: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxWallMs: number;
  maxToolMs: number;
};
export const DEFAULT_LIMITS: Limits = {
  maxTurns: 25,
  maxToolCalls: 80,
  maxInputTokens: 500_000,
  maxOutputTokens: 50_000,
  maxWallMs: 180_000,
  maxToolMs: 30_000,
};
export type Trace = (event: Record<string, unknown>) => void;
export type LoopResult = {
  stopReason: string;
  answer: string;
  turns: number;
  toolCalls: number;
  toolErrors: number;
  recoveryCalls: number;
  snapshotCalls: number;
  commandSteps: number;
  outputUtf16: number;
  outputUtf8: number;
  usage: TokenUsage;
  modelLatencyMs: number;
  toolLatencyMs: number;
  peakInputTokens: number;
  resolvedModels: string[];
  historyResets: number;
  latencyMs: number;
};
export type TrialResult = ReportTrial &
  LoopResult & {
    grade: FixtureGrade;
    fixtureSha256: string | null;
    promptSha256: string | null;
    browserVersion: string | null;
    setupMs: number;
    error?: string;
  };

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
const blankLoop = (): LoopResult => ({
  stopReason: "setup_error",
  answer: "",
  turns: 0,
  toolCalls: 0,
  toolErrors: 0,
  recoveryCalls: 0,
  snapshotCalls: 0,
  commandSteps: 0,
  outputUtf16: 0,
  outputUtf8: 0,
  usage: emptyUsage(),
  modelLatencyMs: 0,
  toolLatencyMs: 0,
  peakInputTokens: 0,
  resolvedModels: [],
  historyResets: 0,
  latencyMs: 0,
});

async function bounded<T>(
  work: Promise<T>,
  ms: number,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  let timer: NodeJS.Timeout | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("tool_timeout")),
          Math.max(1, ms),
        );
        abort = () => reject(new Error("interrupted"));
        signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener("abort", abort);
  }
}

/** Real closed loop; tests inject responses only to validate plumbing, never produce agent scores. */
export async function runAgentLoop(options: {
  provider: ProviderOptions;
  plan: TrialPlan;
  prompt: string;
  origin: string;
  limits: Limits;
  snapshotMax: number | "all";
  contextResetAfter?: number;
  signal: AbortSignal;
  trace: Trace;
  execute: (commands: string) => Promise<{ text: string; isError: boolean }>;
  request?: typeof requestTurn;
}): Promise<LoopResult> {
  const { provider, plan, prompt, origin, limits, signal, trace } = options;
  const request = options.request ?? requestTurn;
  const result = blankLoop();
  const started = performance.now();
  let history: HistoryEntry[] = [{ role: "user", text: prompt }];
  const tool = benchmarkTool();
  const remaining = () => limits.maxWallMs - (performance.now() - started);
  trace({
    type: "episode_start",
    plan,
    system: SYSTEM_PROMPT,
    prompt,
    tool,
    limits,
    snapshotMax: options.snapshotMax,
    contextResetAfter: options.contextResetAfter ?? null,
  });
  try {
    for (let index = 0; index < limits.maxTurns; index++) {
      if (signal.aborted) {
        result.stopReason = "interrupted";
        break;
      }
      if (remaining() <= 0) {
        result.stopReason = "wall_limit";
        break;
      }
      if (
        result.usage.inputTokens >= limits.maxInputTokens ||
        result.usage.outputTokens >= limits.maxOutputTokens
      ) {
        result.stopReason = "token_limit";
        break;
      }
      if (result.toolCalls >= limits.maxToolCalls) {
        result.stopReason = "tool_limit";
        break;
      }
      const modelStarted = performance.now();
      let reply;
      result.turns++;
      try {
        reply = await request(
          {
            ...provider,
            maxOutputTokens: Math.min(
              provider.maxOutputTokens,
              limits.maxOutputTokens - result.usage.outputTokens,
            ),
          },
          SYSTEM_PROMPT,
          tool,
          history,
          AbortSignal.any([
            signal,
            AbortSignal.timeout(Math.max(1, Math.ceil(remaining()))),
          ]),
        );
      } catch (error) {
        // A rejected or interrupted request may have consumed tokens. They are unknown, never zero.
        result.usage.complete = false;
        result.stopReason = signal.aborted
          ? "interrupted"
          : remaining() <= 0
            ? "wall_limit"
            : "provider_error";
        trace({
          type: "provider_error",
          error: errorText(error),
          stopReason: result.stopReason,
        });
        break;
      } finally {
        result.modelLatencyMs += performance.now() - modelStarted;
      }
      addUsage(result.usage, reply.usage);
      result.peakInputTokens = Math.max(
        result.peakInputTokens,
        reply.usage.inputTokens,
      );
      if (!result.resolvedModels.includes(reply.model))
        result.resolvedModels.push(reply.model);
      trace({ type: "model", turn: result.turns, reply });
      history.push({ role: "assistant", reply });
      result.answer = reply.text;
      if (result.resolvedModels.length > 1) {
        result.stopReason = "model_changed";
        break;
      }
      if (
        result.usage.inputTokens > limits.maxInputTokens ||
        result.usage.outputTokens > limits.maxOutputTokens
      ) {
        result.stopReason = "token_limit";
        break;
      }
      if (!reply.calls.length) {
        result.stopReason = ["end_turn", "stop"].includes(reply.stopReason)
          ? "completed"
          : "model_output_limit";
        break;
      }
      if (!["tool_use", "tool_calls"].includes(reply.stopReason)) {
        result.stopReason = "model_output_limit";
        break;
      }
      if (
        result.usage.inputTokens >= limits.maxInputTokens ||
        result.usage.outputTokens >= limits.maxOutputTokens
      ) {
        result.stopReason = "token_limit";
        break;
      }
      const observations: Observation[] = [];
      let terminal = false;
      for (const call of reply.calls) {
        if (
          signal.aborted ||
          remaining() <= 0 ||
          result.toolCalls >= limits.maxToolCalls
        ) {
          result.stopReason = signal.aborted
            ? "interrupted"
            : remaining() <= 0
              ? "wall_limit"
              : "tool_limit";
          terminal = true;
          break;
        }
        result.toolCalls++;
        const toolStarted = performance.now();
        let text: string;
        let isError = false;
        let executed: string | null = null;
        try {
          if (call.name !== "browser")
            throw new Error("Only the browser tool is available");
          const input =
            call.input && typeof call.input === "object"
              ? (call.input as Record<string, unknown>)
              : {};
          const policy = applyPolicy(
            input.commands,
            plan.arm,
            origin,
            options.snapshotMax,
          );
          executed = policy.commands;
          result.snapshotCalls += policy.snapshots;
          result.recoveryCalls += policy.recoveryCalls;
          result.commandSteps += policy.steps;
          const response = await bounded(
            options.execute(executed),
            Math.min(limits.maxToolMs, remaining()),
            signal,
          );
          text = response.text;
          isError = response.isError;
        } catch (error) {
          text = errorText(error);
          isError = true;
          if (["tool_timeout", "interrupted"].includes(text)) {
            result.stopReason = text;
            terminal = true;
          }
        }
        if (isError) result.toolErrors++;
        const elapsedMs = performance.now() - toolStarted;
        result.toolLatencyMs += elapsedMs;
        result.outputUtf16 += text.length;
        result.outputUtf8 += Buffer.byteLength(text, "utf8");
        observations.push({ id: call.id, text, isError });
        trace({
          type: "tool",
          turn: result.turns,
          toolCall: result.toolCalls,
          call,
          executed,
          text,
          isError,
          elapsedMs,
        });
        if (terminal) break;
      }
      if (terminal) break;
      history.push({ role: "tool", observations });
      if (
        options.contextResetAfter &&
        result.toolCalls >= options.contextResetAfter &&
        result.historyResets === 0
      ) {
        const note =
          "The earlier conversation and observations are no longer available. The browser and application state are unchanged. Continue the original task; recover any missing snapshot baseline explicitly.";
        history = [{ role: "user", text: `${prompt}\n\n${note}` }];
        result.historyResets++;
        trace({ type: "context_reset", afterToolCall: result.toolCalls, note });
      }
      result.stopReason = "turn_limit";
    }
  } finally {
    result.latencyMs = performance.now() - started;
  }
  return result;
}

/** Each trial owns a browser process, a fresh profile, fixture server, session and conversation. */
export async function runTrial(options: {
  plan: TrialPlan;
  provider: ProviderOptions;
  limits: Limits;
  snapshotMax: number | "all";
  prices?: Prices;
  contextResetAfter?: number;
  signal: AbortSignal;
  trace: Trace;
}): Promise<TrialResult> {
  const started = performance.now();
  let fixture: BenchmarkFixture | undefined;
  let backend: LaunchedBackend | undefined;
  let engine: CommandEngine | undefined;
  let closed = false;
  let phase: "setup" | "agent" | "grade" = "setup";
  const result: TrialResult = {
    ...options.plan,
    ...blankLoop(),
    kind: "agent",
    success: false,
    provider: options.provider.provider,
    model: options.provider.model,
    costUsd: null,
    grade: {
      passed: false,
      checks: [{ name: "fixture initialized", passed: false }],
    },
    fixtureSha256: null,
    promptSha256: null,
    browserVersion: null,
    setupMs: 0,
  };
  const closeBrowser = async () => {
    if (closed) return;
    closed = true;
    (engine as CommandEngine & { dispose?: () => void })?.dispose?.();
    await backend?.close();
  };
  try {
    options.signal.throwIfAborted();
    fixture = await startBenchmarkFixture(
      options.plan.taskId,
      options.plan.taskSeed,
    );
    result.fixtureSha256 = fixture.sha256;
    result.promptSha256 = sha256(
      fixture.task.prompt.replaceAll(fixture.origin, "<fixture-origin>"),
    );
    backend = await LaunchedBackend.launch();
    const context = backend.pageOf(backend.tabs()[0].tabId).context();
    result.browserVersion = context.browser()!.version();
    // Tasks contain no external resources. Block accidental off-fixture requests too.
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      return url.origin === fixture!.origin
        ? route.continue()
        : route.abort("blockedbyclient");
    });
    engine = createCommandEngine({ backend });
    engine.openSession({
      id: "benchmark",
      app: { id: "benchmark", name: "Agent benchmark" },
      capabilities: [],
      io: {
        readFile: async () => {
          throw new Error("File access is disabled in the benchmark");
        },
        writeFile: async () => {
          throw new Error("File access is disabled in the benchmark");
        },
      },
    });
    result.setupMs = performance.now() - started;
    phase = "agent";
    Object.assign(
      result,
      await runAgentLoop({
        ...options,
        origin: fixture.origin,
        prompt: fixture.task.prompt,
        execute: async (commands) => {
          const output = await engine!.callTool("benchmark", "browser", {
            commands,
          });
          return {
            text: output.content
              .filter((block) => block.type === "text")
              .map((block) => block.text)
              .join("\n"),
            isError: !!output.isError,
          };
        },
      }),
    );
    // Stop outstanding browser activity before grading a timed-out/aborted action.
    await closeBrowser();
    phase = "grade";
    result.grade = await fixture.grade();
    result.success = result.stopReason === "completed" && result.grade.passed;
    result.costUsd = usageCost(result.usage, options.prices);
  } catch (error) {
    result.stopReason = options.signal.aborted
      ? "interrupted"
      : phase === "setup"
        ? "setup_error"
        : "trial_error";
    result.error = errorText(error);
    options.trace({ type: "trial_error", error: result.error });
  } finally {
    try {
      await closeBrowser();
    } catch (error) {
      result.success = false;
      result.stopReason = "cleanup_error";
      result.error = errorText(error);
    }
    try {
      await fixture?.close();
    } catch (error) {
      result.success = false;
      result.stopReason = "cleanup_error";
      result.error = errorText(error);
    }
    if (result.setupMs === 0) result.setupMs = performance.now() - started;
    options.trace({ type: "trial_result", result });
  }
  return result;
}
