import { describe, expect, it } from "vitest";

import { benchmarkTool } from "./policy";
import {
  addUsage,
  emptyUsage,
  normalizeUsage,
  requestTurn,
  usageCost,
  validateEndpoint,
  type HistoryEntry,
} from "./providers";

describe("provider usage and real request construction", () => {
  it("counts Anthropic cache buckets once and OpenAI cache tokens as a subset", () => {
    const a = normalizeUsage("anthropic", {
      input_tokens: 20,
      output_tokens: 5,
      cache_read_input_tokens: 80,
      cache_creation_input_tokens: 10,
    });
    const o = normalizeUsage("openai", {
      prompt_tokens: 110,
      completion_tokens: 5,
      prompt_tokens_details: { cached_tokens: 80 },
      completion_tokens_details: { reasoning_tokens: 3 },
    });
    expect(a.inputTokens).toBe(110);
    expect(o.inputTokens).toBe(110);
    expect(o.outputTokens).toBe(5);
    const total = emptyUsage();
    addUsage(total, a);
    addUsage(total, o);
    expect(total.inputTokens).toBe(220);
    expect(total.outputTokens).toBe(10);
  });

  it.each([
    [
      "openai",
      {
        prompt_tokens: 10,
        completion_tokens: 3,
        prompt_tokens_details: { cached_tokens: -1 },
      },
    ],
    [
      "openai",
      {
        prompt_tokens: 10,
        completion_tokens: 3,
        completion_tokens_details: { reasoning_tokens: "4" },
      },
    ],
    [
      "openai",
      {
        prompt_tokens: 10,
        completion_tokens: 3,
        prompt_tokens_details: { cached_tokens: 11 },
      },
    ],
    [
      "anthropic",
      { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: "10" },
    ],
    ["anthropic", undefined],
  ] as const)(
    "marks missing/malformed usage unknown (%s)",
    (provider, usage) => {
      expect(normalizeUsage(provider, usage).complete).toBe(false);
    },
  );

  it("requires explicit cache rates and never prices unknown usage", () => {
    const usage = normalizeUsage("anthropic", {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 10,
    });
    expect(usageCost(usage)).toBeNull();
    expect(
      usageCost(usage, { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }),
    ).toBeNull();
    expect(
      usageCost(usage, {
        inputUsdPerMillion: 1,
        outputUsdPerMillion: 2,
        cacheReadUsdPerMillion: 0.1,
        cacheWriteUsdPerMillion: 1.25,
      }),
    ).toBeCloseTo(0.0002145);
    expect(
      usageCost(
        { ...usage, complete: false },
        { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      ),
    ).toBeNull();
  });

  it("feeds an actual tool result and the full previous assistant message into the next request", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetcher: typeof fetch = async (_url, options) => {
      bodies.push(JSON.parse(String(options?.body)));
      return new Response(
        JSON.stringify({
          model: "test-model-version",
          choices: [
            {
              finish_reason: bodies.length === 1 ? "tool_calls" : "stop",
              message:
                bodies.length === 1
                  ? {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "a",
                          type: "function",
                          function: {
                            name: "browser",
                            arguments: '{"commands":"snapshot"}',
                          },
                        },
                      ],
                    }
                  : { role: "assistant", content: "done" },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }),
        { headers: { "content-type": "application/json" } },
      );
    };
    const options = {
      provider: "openai" as const,
      endpoint: "http://127.0.0.1:1234/v1/chat/completions",
      model: "test-model",
      maxOutputTokens: 200,
    };
    const history: HistoryEntry[] = [{ role: "user", text: "Find the total" }];
    const first = await requestTurn(
      options,
      "system",
      benchmarkTool(),
      history,
      new AbortController().signal,
      fetcher,
    );
    expect(first.calls[0].input).toEqual({ commands: "snapshot" });
    history.push(
      { role: "assistant", reply: first },
      {
        role: "tool",
        observations: [{ id: "a", text: "Total 123", isError: false }],
      },
    );
    const second = await requestTurn(
      options,
      "system",
      benchmarkTool(),
      history,
      new AbortController().signal,
      fetcher,
    );
    expect(second.text).toBe("done");
    expect(bodies[1].messages).toEqual([
      { role: "system", content: "system" },
      { role: "user", content: "Find the total" },
      first.message,
      { role: "tool", tool_call_id: "a", content: "Total 123" },
    ]);
    expect(bodies[1].max_completion_tokens).toBe(200);
  });

  it("uses native Anthropic tool results, retains usage and performs no HTTP retry", async () => {
    let requests = 0;
    const fetcher: typeof fetch = async (_url, options) => {
      requests++;
      const body = JSON.parse(String(options?.body));
      expect(body.system).toBe("system");
      expect(body.tools[0].input_schema).toEqual(benchmarkTool().inputSchema);
      expect((options!.headers as Record<string, string>)["x-api-key"]).toBe(
        "fake-test-key",
      );
      return new Response("do not log provider response secrets", {
        status: 429,
      });
    };
    await expect(
      requestTurn(
        {
          provider: "anthropic",
          model: "model",
          endpoint: "https://api.anthropic.com/v1/messages",
          apiKey: "fake-test-key",
          maxOutputTokens: 100,
        },
        "system",
        benchmarkTool(),
        [{ role: "user", text: "task" }],
        new AbortController().signal,
        fetcher,
      ),
    ).rejects.toThrow("HTTP 429");
    expect(requests).toBe(1);
  });

  it.each([
    "https://user:password@api.example/v1",
    "https://api.example/v1?key=secret",
    "http://api.example/v1",
  ])("rejects unsafe endpoint encoding: %s", (url) => {
    expect(() => validateEndpoint(url)).toThrow();
  });
});
