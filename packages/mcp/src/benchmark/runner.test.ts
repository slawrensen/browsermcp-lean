/** These are simulated provider tests, never recorded as live-agent evidence. */
import { describe, expect, it, vi } from "vitest";

import { emptyUsage, type ModelReply, type requestTurn } from "./providers";
import { createSchedule } from "./report";
import { DEFAULT_LIMITS, runAgentLoop, runTrial } from "./runner";

const plan = createSchedule({
  tasks: [{ id: "form", family: "form" }],
  repeats: 1,
  seed: 1,
}).find((p) => p.arm === "delta")!;
const provider = {
  provider: "openai" as const,
  model: "fixture-model",
  endpoint: "http://127.0.0.1:1234/v1/chat/completions",
  maxOutputTokens: 100,
};
const reply = (commands?: string): ModelReply => ({
  text: commands ? "" : "Done",
  calls: commands ? [{ id: "call", name: "browser", input: { commands } }] : [],
  usage: { ...emptyUsage(), inputTokens: 200, outputTokens: 10 },
  model: "fixture-model-1",
  stopReason: commands ? "tool_calls" : "stop",
  requestId: null,
  message: {},
});
const base = () => ({
  provider,
  plan,
  prompt: "Save the correct row",
  origin: "http://127.0.0.1:34781",
  limits: DEFAULT_LIMITS,
  snapshotMax: "all" as const,
  signal: new AbortController().signal,
  trace: (_event: Record<string, unknown>) => {},
});

describe("real-agent loop controls with simulated provider responses", () => {
  it("records a missing browser as a setup failure without an API call or an uncaught process error", async () => {
    vi.stubEnv(
      "PLAYWRIGHT_CHROMIUM_EXECUTABLE",
      "/nonexistent/browsermcp-test-chromium",
    );
    try {
      const result = await runTrial({ ...base() });
      expect(result.stopReason).toBe("setup_error");
      expect(result.turns).toBe(0);
      expect(result.success).toBe(false);
      expect(result.error).toContain("ENOENT");
      expect(result.resolvedModels).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("lets subsequent model requests depend on returned observations and counts repeated full context usage", async () => {
    let calls = 0;
    const request: typeof requestTurn = async (
      _provider,
      _system,
      _tool,
      history,
    ) => {
      calls++;
      if (calls === 1) return reply("snapshot");
      expect(history.at(-1)).toEqual({
        role: "tool",
        observations: [
          { id: "call", text: "observed fresh state", isError: false },
        ],
      });
      return reply();
    };
    const result = await runAgentLoop({
      ...base(),
      request,
      execute: async (commands) => {
        expect(commands).toBe("snapshot --max all --delta");
        return { text: "observed fresh state", isError: false };
      },
    });
    expect(result.stopReason).toBe("completed");
    expect(result.turns).toBe(2);
    expect(result.usage.inputTokens).toBe(400);
    expect(result.outputUtf16).toBe("observed fresh state".length);
  });

  it("records policy errors and returns them to the model without effects", async () => {
    let count = 0;
    let executions = 0;
    const result = await runAgentLoop({
      ...base(),
      request: async (_p, _s, _t, history) => {
        if (count++ === 0) return reply("eval '() => fetch(\"/submit\")'");
        const last = history.at(-1);
        expect(last?.role).toBe("tool");
        if (last?.role === "tool")
          expect(last.observations[0].isError).toBe(true);
        return reply();
      },
      execute: async () => {
        executions++;
        return { text: "unexpected", isError: false };
      },
    });
    expect(executions).toBe(0);
    expect(result.toolErrors).toBe(1);
  });

  it.each(["budget", "truncated", "model-drift"])(
    "does not execute actions after invalid request outcome: %s",
    async (scenario) => {
      let requests = 0;
      let executions = 0;
      const result = await runAgentLoop({
        ...base(),
        limits: {
          ...DEFAULT_LIMITS,
          maxInputTokens: scenario === "budget" ? 100 : 1000,
        },
        request: async () => {
          requests++;
          return {
            ...reply("snapshot"),
            ...(scenario === "truncated" ? { stopReason: "length" } : {}),
            ...(scenario === "model-drift" && requests > 1
              ? { model: "other-model" }
              : {}),
          };
        },
        execute: async () => {
          executions++;
          return { text: "state", isError: false };
        },
      });
      expect(result.stopReason).toBe(
        scenario === "budget"
          ? "token_limit"
          : scenario === "truncated"
            ? "model_output_limit"
            : "model_changed",
      );
      expect(executions).toBe(scenario === "model-drift" ? 1 : 0);
    },
  );

  it("fails closed on tool timeout and never starts the next requested action", async () => {
    let executions = 0;
    const result = await runAgentLoop({
      ...base(),
      limits: { ...DEFAULT_LIMITS, maxToolMs: 5 },
      request: async () => ({
        ...reply("snapshot"),
        calls: [
          ...reply("snapshot").calls,
          { id: "later", name: "browser", input: { commands: "click e1" } },
        ],
      }),
      execute: async () => {
        executions++;
        return new Promise(() => {});
      },
    });
    expect(result.stopReason).toBe("tool_timeout");
    expect(executions).toBe(1);
    expect(result.toolErrors).toBe(1);
  });

  it("marks failed API usage unknown while preserving prior measured requests", async () => {
    let requests = 0;
    const result = await runAgentLoop({
      ...base(),
      request: async () => {
        if (++requests === 1) return reply("snapshot");
        throw new Error("HTTP failure");
      },
      execute: async () => ({ text: "state", isError: false }),
    });
    expect(result.stopReason).toBe("provider_error");
    expect(result.usage.complete).toBe(false);
    expect(result.usage.inputTokens).toBe(200);
  });

  it("injects explicit history loss once without forgetting accumulated usage", async () => {
    let requests = 0;
    const events: Record<string, unknown>[] = [];
    const result = await runAgentLoop({
      ...base(),
      contextResetAfter: 1,
      trace: (event) => events.push(event),
      request: async (_p, _s, _t, history) => {
        if (++requests === 1) return reply("snapshot");
        if (requests === 2) {
          expect(history).toHaveLength(1);
          expect(JSON.stringify(history)).toContain("no longer available");
          return reply("snapshot --full");
        }
        return reply();
      },
      execute: async () => ({ text: "fresh view", isError: false }),
    });
    expect(result.historyResets).toBe(1);
    expect(result.recoveryCalls).toBe(1);
    expect(result.usage.inputTokens).toBe(600);
    expect(
      events.filter((event) => event.type === "context_reset"),
    ).toHaveLength(1);
  });
});
