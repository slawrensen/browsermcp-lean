/** Regression tests for hostile-sized page output and complete-only snapshot commits. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { COMMANDS_BY_NAME } from "@/commands/commands";
import {
  createCommandEngine,
  MAX_COMMANDS,
  MAX_INPUT_CHARS,
  stepLimits,
} from "@/commands/engine";
import { RESPONSE_CAP, StepError } from "@/commands/output";
import type { BrowserBackend, CommandEngine } from "@/contracts";

let h: ReturnType<typeof startBudgetHarness>;
let ran = 0;
let delivered: string[] = [];

beforeAll(async () => {
  h = startBudgetHarness();
  // Controlled output sources exercise the real engine, without making tests
  // depend on the exact size of a third party web page or Playwright errors.
  COMMANDS_BY_NAME.set("budget-fixture", {
    name: "budget-fixture",
    usage: "budget-fixture <mode>",
    help: "Test-only output source",
    noPage: true,
    maxArgs: 1,
    async run(ctx) {
      ran++;
      const mode = ctx.args.positional[0]?.text;
      if (mode === "fail")
        throw new StepError(`failure reason ${"🧭".repeat(60_000)}`);
      if (mode === "late") {
        await new Promise((resolve) => setTimeout(resolve, 150));
        ctx.print("late snapshot", () => delivered.push("late"));
      } else if (mode === "huge" || mode === "plain") {
        ctx.note("🧭".repeat(60_000));
        ctx.print(
          "snapshot mode=full\n" + "🧭".repeat(60_000),
          mode === "huge" ? () => delivered.push("huge") : undefined,
        );
      } else if (mode === "large") {
        ctx.print("x".repeat(75_000), () => delivered.push("large"));
      } else {
        ctx.print("complete snapshot", () => delivered.push("small"));
      }
    },
  });
});

/** No pages or transport are needed to test the real engine's output contract. */
function startBudgetHarness() {
  const unused = async (): Promise<never> => {
    throw new Error("Unexpected browser access in budget test");
  };
  const backend: BrowserBackend = {
    connected: true,
    paused: false,
    unavailableReason: () => null,
    browsers: () => [],
    tabs: () => [],
    findTab: unused,
    tabClosed: () => false,
    createTab: unused,
    closeTab: unused,
    activateTab: unused,
    setTabMuted: unused,
    groupTab: unused,
    noteActivity: () => {},
    page: unused,
    cdpSession: unused,
    release: unused,
    isClaimed: () => false,
    on: () => () => {},
  };
  const engine = createCommandEngine({ backend });
  let nextSession = 0;
  return {
    openSession() {
      const id = `budget-${++nextSession}`;
      engine.openSession({
        id,
        app: { id: "budget-test", name: "Budget test" },
        capabilities: [],
        io: { readFile: unused, writeFile: unused },
      });
      return id;
    },
    async call(session: string, commands: string | string[]) {
      const result = await engine.callTool(session, "browser", { commands });
      const text = result.content
        .filter((item) => item.type === "text")
        .map((item) => item.text)
        .join("\n");
      return { text, isError: !!result.isError };
    },
    close() {
      (engine as CommandEngine & { dispose(): void }).dispose();
    },
  };
}

afterAll(async () => {
  COMMANDS_BY_NAME.delete("budget-fixture");
  await h?.close();
});

describe("strict aggregate text budgets", () => {
  it("bounds 64 giant read/status lines while preserving the terminal failure", async () => {
    const commands = Array.from(
      { length: MAX_COMMANDS - 1 },
      () => "budget-fixture plain",
    );
    commands.push("budget-fixture fail");
    const { text, isError } = await h.call(h.openSession(), commands);
    expect(text.length).toBeLessThanOrEqual(RESPONSE_CAP);
    expect(text).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(text.match(/^✓ budget-fixture plain/gm)).toHaveLength(
      MAX_COMMANDS - 1,
    );
    expect(text).toContain(
      `✗ step ${MAX_COMMANDS}: budget-fixture fail — failure reason`,
    );
    expect(text).toContain("characters left out");
    expect(isError).toBe(true);
  });

  it("retains a requested 75000-character read when it fits", async () => {
    delivered = [];
    const { text } = await h.call(h.openSession(), "budget-fixture large");
    expect(text).toContain("x".repeat(75_000));
    expect(text.length).toBeLessThanOrEqual(RESPONSE_CAP);
    expect(delivered).toEqual(["large"]);
  });

  it("commits complete entries and never commits partial or omitted entries", async () => {
    delivered = [];
    const { text } = await h.call(
      h.openSession(),
      "budget-fixture small\nbudget-fixture huge\nbudget-fixture small",
    );
    expect(text).toContain("complete snapshot");
    expect(text).toContain("characters left out");
    expect(text).toContain("snapshot omitted");
    expect(text).toContain("baseline unchanged");
    expect(text).not.toContain("snapshot mode=full");
    expect(delivered).toEqual(["small"]);
  });

  it("never commits output produced after a step was abandoned", async () => {
    delivered = [];
    const previous = stepLimits.defaultMs;
    stepLimits.defaultMs = 40;
    try {
      const { text, isError } = await h.call(
        h.openSession(),
        "budget-fixture late",
      );
      expect(isError).toBe(true);
      expect(text).toContain("step was abandoned");
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(delivered).toEqual([]);
    } finally {
      stepLimits.defaultMs = previous;
    }
  });

  it("rejects too many commands and oversized input before any effects", async () => {
    ran = 0;
    const session = h.openSession();
    const count = await h.call(
      session,
      Array(MAX_COMMANDS + 1).fill("budget-fixture small"),
    );
    expect(count.isError).toBe(true);
    expect(count.text).toContain(
      `Nothing ran: a call accepts at most ${MAX_COMMANDS} commands`,
    );
    const size = await h.call(
      session,
      "budget-fixture small\n#" + "x".repeat(MAX_INPUT_CHARS),
    );
    expect(size.isError).toBe(true);
    expect(size.text).toContain(
      `Nothing ran: a call accepts at most ${MAX_INPUT_CHARS} input characters`,
    );
    expect(ran).toBe(0);
  });

  it("bounds preflight errors without losing the zero-effects statement", async () => {
    ran = 0;
    const { text, isError } = await h.call(
      h.openSession(),
      "missing".repeat(30_000),
    );
    expect(isError).toBe(true);
    expect(text.length).toBeLessThanOrEqual(RESPONSE_CAP);
    expect(text).toContain("Nothing ran");
    expect(ran).toBe(0);
  });
});
