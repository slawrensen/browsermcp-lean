/** Delta delivery and navigation-race regressions against real Chromium. */
import { EventEmitter } from "node:events";
import type { Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { COMMANDS_BY_NAME, type StepContext } from "@/commands/commands";
import { SnapshotHistory } from "@/commands/snapshot-history";
import { type Harness, startHarness } from "@/commands/testing/harness";

let h: Harness;
const u = (path: string) => h.fixtures.url(path);

async function pageOf(session: string) {
  const tabs = await h.run(session, "tab list");
  const id = /\* (\d+)/.exec(tabs)?.[1];
  if (!id) throw new Error(`No current fixture tab: ${tabs}`);
  return h.backend.page(Number(id));
}

describe("delta delivery and document races", () => {
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(() => h?.close());

  it("uses a complete earlier snapshot in the same batch as its baseline", async () => {
    const session = h.openSession();
    await h.run(session, `goto ${u("/form")}`);
    const { text, isError } = await h.call(
      session,
      "snapshot -i --delta\nsnapshot -i --delta",
    );
    expect(isError).toBe(false);
    const headers = [
      ...text.matchAll(/\[snapshot mode=(\w+) revision=(\d+)[^\]]*\]/g),
    ];
    expect(headers.map((match) => match[1])).toEqual(["full", "unchanged"]);
    expect(headers[1]?.[2]).toBe(headers[0]?.[2]);
  });

  it("does not advance a baseline when the aggregate response omits its complete delta", async () => {
    const session = h.openSession();
    await h.run(session, `goto ${u("/misc")}`);
    const page = await pageOf(session);
    await page.evaluate(() => {
      document.body.replaceChildren();
      for (let index = 0; index < 24; index++) {
        const button = document.createElement("button");
        button.textContent = `Item ${index}`;
        document.body.append(button);
      }
    });
    const first = await h.run(session, "snapshot -i --delta");
    const revision = /mode=full revision=(\d+)/.exec(first)?.[1];
    expect(revision).toBeDefined();
    await page
      .getByRole("button", { name: "Item 12", exact: true })
      .evaluate((button) => {
        button.textContent = "Updated item";
      });

    // The snapshot itself is well below --max. Earlier reads fill the total
    // response budget, so its complete envelope must be omitted atomically.
    const large = `eval "() => 'x'.repeat(60000)" --max all`;
    const omitted = await h.run(
      session,
      `${large}\n${large}\nsnapshot -i --delta`,
    );
    expect(omitted).toContain("snapshot omitted");
    expect(omitted).toContain("baseline unchanged");
    expect(omitted).not.toContain("[snapshot mode=");
    const retry = await h.run(session, "snapshot -i --delta");
    expect(retry).toContain("mode=delta");
    expect(retry).toContain(`base=${revision}`);
    expect(retry).toContain("Updated item");
    expect(await h.run(session, "snapshot -i --delta")).toContain(
      "mode=unchanged",
    );
  });

  it("rejects a main-document reload between capture and delivery", async () => {
    const session = h.openSession();
    await h.run(session, `goto ${u("/form")}\nsnapshot -i --delta`);
    const page = await pageOf(session);
    const capture = page.ariaSnapshotJSON.bind(page);
    const spy = vi
      .spyOn(page, "ariaSnapshotJSON")
      .mockImplementationOnce(async (...args) => {
        const nodes = await capture(...args);
        await page.reload({ waitUntil: "domcontentloaded" });
        return nodes;
      });
    try {
      const result = await h.call(session, "snapshot -i --delta");
      expect(result.isError).toBe(true);
      expect(result.text).toContain("navigated while taking the snapshot");
      expect(result.text).not.toContain("[snapshot mode=");
    } finally {
      spy.mockRestore();
    }
    expect(await h.run(session, "snapshot -i --delta")).toContain("mode=full");
  });

  it("rejects iframe navigation during capture even when the main URL is unchanged", async () => {
    const session = h.openSession();
    await h.run(session, `goto ${u("/iframe")}\nsnapshot -i --delta`);
    const page = await pageOf(session);
    const originalUrl = page.url();
    const child = page.frames().find((frame) => frame.parentFrame());
    if (!child) throw new Error("Fixture iframe is missing");
    const capture = page.ariaSnapshotJSON.bind(page);
    const spy = vi
      .spyOn(page, "ariaSnapshotJSON")
      .mockImplementationOnce(async (...args) => {
        const nodes = await capture(...args);
        await child.goto(u("/misc"), { waitUntil: "domcontentloaded" });
        return nodes;
      });
    try {
      const result = await h.call(session, "snapshot -i --delta");
      expect(result.isError).toBe(true);
      expect(result.text).toContain("navigated while taking the snapshot");
      expect(page.url()).toBe(originalUrl);
    } finally {
      spy.mockRestore();
    }
    expect(await h.run(session, "snapshot -i --delta")).toContain("mode=full");
  });
});

describe("deterministic capture races", () => {
  function fixture() {
    const nodes = [
      {
        role: "main",
        ref: "f1e1",
        children: [{ role: "button", ref: "f1e2", name: "Save" }],
      },
    ];
    const events = Object.assign(new EventEmitter(), {
      url: () => "https://example.test/same-url",
      ariaSnapshotJSON: vi.fn(async () => structuredClone(nodes)),
    });
    const page = events as unknown as Page;
    const printed: { text: string; delivered?: () => void }[] = [];
    const history = new SnapshotHistory();
    const unused = async (): Promise<never> => {
      throw new Error("Unexpected fixture access");
    };
    const ctx: StepContext = {
      args: { positional: [], flags: { delta: true, i: true } },
      io: { readFile: unused, writeFile: unused },
      capabilities: [],
      snapshotHistory: history,
      print: (text, delivered) => printed.push({ text, delivered }),
      note: () => {},
      image: () => {},
      page: async () => page,
      tab: unused,
      currentTabId: () => 1,
      pageForGoto: unused,
      internalCdp: unused,
      agentCdp: unused,
      tabs: {
        list: unused,
        create: unused,
        browserOf: () => undefined,
        select: unused,
        close: unused,
        setMuted: unused,
      },
      browsers: {
        several: () => false,
        list: () => "",
        use: () => {
          throw new Error("Unexpected browser change");
        },
      },
    };
    const run = () => COMMANDS_BY_NAME.get("snapshot")!.run(ctx);
    return { nodes, events, history, printed, run };
  }

  it("rejects navigation while an asynchronous snapshot capture is pending", async () => {
    const f = fixture();
    let resume!: () => void;
    let started!: () => void;
    const begun = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      resume = resolve;
    });
    f.events.ariaSnapshotJSON.mockImplementationOnce(async () => {
      started();
      await pending;
      return structuredClone(f.nodes);
    });
    const reading = f.run();
    const rejected = expect(reading).rejects.toThrow(
      "navigated while taking the snapshot",
    );
    await begun;
    f.events.emit("framenavigated");
    resume();
    await rejected;
    expect(f.printed).toEqual([]);
    await f.run();
    expect(f.printed[0]?.text).toContain("mode=full");
  });

  it("does not commit a prepared snapshot after its document changed", async () => {
    const f = fixture();
    let commits = 0;
    const prepare = f.history.prepare.bind(f.history);
    vi.spyOn(f.history, "prepare").mockImplementation((observation) => {
      const result = prepare(observation);
      const delivered = result.delivered;
      return {
        ...result,
        delivered: () => {
          commits++;
          delivered?.();
        },
      };
    });
    await f.run();
    expect(f.printed[0]?.text).toContain("mode=full");
    f.events.emit("framedetached");
    f.printed[0]?.delivered?.();
    expect(commits).toBe(0);
    await f.run();
    expect(f.printed[1]?.text).toContain("mode=full");
    f.printed[1]?.delivered?.();
    expect(commits).toBe(1);
    await f.run();
    expect(f.printed[2]?.text).toContain("mode=unchanged");
  });
});
