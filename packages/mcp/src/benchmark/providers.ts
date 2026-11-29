/** Small, explicit HTTP adapters. No SDK retries, hidden summarization, or guessed usage/prices. */
import type { benchmarkTool } from "./policy";

export type ProviderName = "anthropic" | "openai";
export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  complete: boolean;
};
export type ModelToolCall = { id: string; name: string; input: unknown };
export type ModelReply = {
  text: string;
  calls: ModelToolCall[];
  usage: TokenUsage;
  model: string;
  stopReason: string;
  requestId: string | null;
  /** Exact model message, including reasoning blocks, for subsequent turns and trace inspection. */
  message: unknown;
};
export type Observation = { id: string; text: string; isError: boolean };
export type HistoryEntry =
  | { role: "user"; text: string }
  | { role: "assistant"; reply: ModelReply }
  | { role: "tool"; observations: Observation[] };
export type ProviderOptions = {
  provider: ProviderName;
  model: string;
  endpoint: string;
  apiKey?: string;
  maxOutputTokens: number;
  temperature?: number;
};
export type Prices = {
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  cacheReadUsdPerMillion?: number;
  cacheWriteUsdPerMillion?: number;
};

export const emptyUsage = (): TokenUsage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  complete: true,
});
const object = (x: unknown): Record<string, unknown> =>
  x && typeof x === "object" && !Array.isArray(x)
    ? (x as Record<string, unknown>)
    : {};
const count = (x: unknown) =>
  typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? x : undefined;

export function normalizeUsage(
  provider: ProviderName,
  value: unknown,
): TokenUsage {
  const u = object(value);
  const result = emptyUsage();
  const input = count(
    provider === "anthropic" ? u.input_tokens : u.prompt_tokens,
  );
  const output = count(
    provider === "anthropic" ? u.output_tokens : u.completion_tokens,
  );
  result.complete = input !== undefined && output !== undefined;
  result.cacheReadTokens =
    count(
      provider === "anthropic"
        ? u.cache_read_input_tokens
        : object(u.prompt_tokens_details).cached_tokens,
    ) ?? 0;
  result.cacheWriteTokens =
    provider === "anthropic" ? (count(u.cache_creation_input_tokens) ?? 0) : 0;
  // Anthropic reports uncached input separately; OpenAI includes cached input in prompt_tokens.
  result.inputTokens =
    (input ?? 0) +
    (provider === "anthropic"
      ? result.cacheReadTokens + result.cacheWriteTokens
      : 0);
  result.outputTokens = output ?? 0;
  result.reasoningTokens =
    count(object(u.completion_tokens_details).reasoning_tokens) ?? 0;
  const optionalCounts =
    provider === "anthropic"
      ? [u.cache_read_input_tokens, u.cache_creation_input_tokens]
      : [
          object(u.prompt_tokens_details).cached_tokens,
          object(u.completion_tokens_details).reasoning_tokens,
        ];
  if (
    optionalCounts.some(
      (value) => value !== undefined && count(value) === undefined,
    )
  )
    result.complete = false;
  if (
    result.cacheReadTokens + result.cacheWriteTokens > result.inputTokens ||
    result.reasoningTokens > result.outputTokens
  )
    result.complete = false;
  return result;
}

export function addUsage(total: TokenUsage, usage: TokenUsage) {
  for (const key of [
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "reasoningTokens",
  ] as const)
    total[key] += usage[key];
  total.complete &&= usage.complete;
}

export function usageCost(usage: TokenUsage, prices?: Prices): number | null {
  if (!prices || !usage.complete) return null;
  if (usage.cacheReadTokens > 0 && prices.cacheReadUsdPerMillion === undefined)
    return null;
  if (
    usage.cacheWriteTokens > 0 &&
    prices.cacheWriteUsdPerMillion === undefined
  )
    return null;
  const uncached =
    usage.inputTokens - usage.cacheReadTokens - usage.cacheWriteTokens;
  return (
    (uncached * prices.inputUsdPerMillion +
      usage.outputTokens * prices.outputUsdPerMillion +
      usage.cacheReadTokens * (prices.cacheReadUsdPerMillion ?? 0) +
      usage.cacheWriteTokens * (prices.cacheWriteUsdPerMillion ?? 0)) /
    1e6
  );
}

export function validateEndpoint(endpoint: string) {
  const url = new URL(endpoint);
  if (url.username || url.password || url.search || url.hash)
    throw new Error(
      "Provider endpoint must not contain credentials, query parameters, or a fragment",
    );
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    throw new Error(
      "Provider endpoint must use HTTPS (HTTP is permitted on loopback only)",
    );
  return url;
}

function messagesFor(
  provider: ProviderName,
  system: string,
  history: HistoryEntry[],
) {
  const messages: unknown[] =
    provider === "openai" ? [{ role: "system", content: system }] : [];
  for (const entry of history) {
    if (entry.role === "user")
      messages.push({ role: "user", content: entry.text });
    else if (entry.role === "assistant")
      messages.push(
        provider === "anthropic"
          ? { role: "assistant", content: entry.reply.message }
          : entry.reply.message,
      );
    else if (provider === "anthropic")
      messages.push({
        role: "user",
        content: entry.observations.map((o) => ({
          type: "tool_result",
          tool_use_id: o.id,
          content: o.text,
          is_error: o.isError,
        })),
      });
    else
      for (const o of entry.observations)
        messages.push({ role: "tool", tool_call_id: o.id, content: o.text });
  }
  return messages;
}

export async function requestTurn(
  options: ProviderOptions,
  system: string,
  tool: ReturnType<typeof benchmarkTool>,
  history: HistoryEntry[],
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<ModelReply> {
  validateEndpoint(options.endpoint);
  const anthropic = options.provider === "anthropic";
  const body = {
    model: options.model,
    ...(anthropic
      ? { system, max_tokens: options.maxOutputTokens }
      : {
          max_completion_tokens: options.maxOutputTokens,
          parallel_tool_calls: false,
        }),
    ...(options.temperature === undefined
      ? {}
      : { temperature: options.temperature }),
    messages: messagesFor(options.provider, system, history),
    tools: anthropic
      ? [
          {
            name: tool.name,
            description: tool.description,
            input_schema: tool.inputSchema,
          },
        ]
      : [
          {
            type: "function",
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.inputSchema,
            },
          },
        ],
  };
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (anthropic) headers["anthropic-version"] = "2023-06-01";
  if (options.apiKey)
    headers[anthropic ? "x-api-key" : "authorization"] = anthropic
      ? options.apiKey
      : `Bearer ${options.apiKey}`;
  const response = await fetcher(options.endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
    redirect: "error",
  });
  if (!response.ok)
    throw new Error(
      `Provider request failed with HTTP ${response.status}; no automatic retry was made`,
    );
  const raw = object(await response.json());
  const usage = normalizeUsage(options.provider, raw.usage);
  const requestId =
    response.headers.get("request-id") ?? response.headers.get("x-request-id");
  if (typeof raw.model !== "string")
    throw new Error("Provider response has no resolved model identifier");
  if (anthropic) {
    if (!Array.isArray(raw.content))
      throw new Error("Provider response has no message content");
    const blocks = raw.content.map(object);
    const calls = blocks
      .filter((b) => b.type === "tool_use")
      .map((b) => {
        if (typeof b.id !== "string" || typeof b.name !== "string")
          throw new Error("Malformed provider tool call");
        return { id: b.id, name: b.name, input: b.input };
      });
    return {
      text: blocks
        .filter((b) => b.type === "text")
        .map((b) => String(b.text ?? ""))
        .join("\n"),
      calls,
      usage,
      model: raw.model,
      requestId,
      stopReason: String(raw.stop_reason),
      message: raw.content,
    };
  }
  const choice = object(
    Array.isArray(raw.choices) ? raw.choices[0] : undefined,
  );
  const message = object(choice.message);
  if (message.role !== "assistant")
    throw new Error("Provider response has no assistant message");
  const calls = (
    Array.isArray(message.tool_calls) ? message.tool_calls : []
  ).map((value) => {
    const call = object(value);
    const fn = object(call.function);
    if (typeof call.id !== "string" || typeof fn.name !== "string")
      throw new Error("Malformed provider tool call");
    let input: unknown;
    try {
      input = JSON.parse(String(fn.arguments));
    } catch {
      input = null;
    }
    return { id: call.id, name: fn.name, input };
  });
  return {
    text: typeof message.content === "string" ? message.content : "",
    calls,
    usage,
    model: raw.model,
    requestId,
    stopReason: String(choice.finish_reason),
    message,
  };
}
