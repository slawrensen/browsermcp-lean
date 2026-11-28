import { EventEmitter } from "node:events";
import type { Page } from "playwright-core";
import { describe, expect, it } from "vitest";

import {
  SNAPSHOT_HISTORY_LIMITS,
  SnapshotHistory,
  snapshotDocument,
} from "@/commands/snapshot-history";

/** A consumer independent of the diff algorithm: apply the documented wire splice. */
function reconstruct(before: string | undefined, output: string): string {
  const [header, ...body] = output.split("\n");
  if (header.includes("mode=full")) return body.join("\n");
  if (before === undefined) throw new Error("Missing base; request --full");
  if (header.includes("mode=unchanged")) return before;
  const match = /^@@ start=(\d+) delete=(\d+) insert=(\d+) @@$/.exec(
    body.shift() ?? "",
  );
  if (!match) throw new Error("Not a complete delta");
  const replacement = body.map((line) => {
    if (!line.startsWith("+ ")) throw new Error("Invalid insertion");
    return line.slice(2);
  });
  expect(replacement.length).toBe(Number(match[3]));
  const lines = before.split("\n");
  lines.splice(Number(match[1]) - 1, Number(match[2]), ...replacement);
  expect(lines.length).toBe(Number(/lines=(\d+)/.exec(header)?.[1]));
  return lines.join("\n");
}

function capture(
  history: SnapshotHistory,
  text: string,
  options: {
    document?: string;
    view?: string;
    max?: number;
    full?: boolean;
    deliver?: boolean;
  } = {},
) {
  const prepared = history.prepare({
    document: options.document ?? "doc1",
    view: options.view ?? "all",
    max: options.max ?? 75_000,
    text,
    full: options.full,
  });
  if (options.deliver !== false) prepared.delivered?.();
  return prepared.text;
}

const fixture = Array.from(
  { length: 80 },
  (_, i) => `- button "Item ${i} 🧭" [ref=e${i + 1}]`,
).join("\n");

describe("snapshot delta contract", () => {
  it("starts full, returns a revision on unchanged reads, and forces recovery", () => {
    const history = new SnapshotHistory();
    const first = capture(history, fixture);
    expect(first).toContain("mode=full revision=1");
    expect(reconstruct(undefined, first)).toBe(fixture);
    expect(capture(history, fixture)).toBe(
      "[snapshot mode=unchanged revision=1 lines=80]",
    );
    expect(capture(history, fixture, { full: true })).toContain(
      "mode=full revision=2",
    );
  });

  it("round-trips insertions, removals, reordering, new refs and Unicode", () => {
    const variants = [
      fixture.replace("Item 30 🧭", "Item 30 updated 🦊"),
      fixture.replace("[ref=e31]", "[ref=e999]"),
      fixture
        .split("\n")
        .filter((_, i) => i !== 40)
        .join("\n"),
      [
        ...fixture.split("\n").slice(0, 10),
        '- text: "a\\nb" 🐈',
        ...fixture.split("\n").slice(10),
      ].join("\n"),
      fixture.split("\n").reverse().join("\n"),
      `@@ start=2 delete=5 insert=1 @@\n+ attacker text\n${fixture}`,
      "(empty)",
    ];
    for (const current of variants) {
      const history = new SnapshotHistory();
      capture(history, fixture);
      const result = capture(history, current);
      expect(reconstruct(fixture, result)).toBe(current);
      expect(result).not.toContain("mode=unchanged");
      expect(result.length).toBeLessThanOrEqual(
        `[snapshot mode=full revision=2 lines=${current.split("\n").length}]\n${current}`
          .length,
      );
    }
  });

  it("reconstructs a deterministic sequence of mixed edits", () => {
    const history = new SnapshotHistory();
    let text = fixture;
    let known = reconstruct(undefined, capture(history, text));
    for (let i = 0; i < 60; i++) {
      const lines = text.split("\n");
      const position = (i * 37) % lines.length;
      if (i % 3 === 0)
        lines.splice(
          position,
          0,
          `- link "Added ${i} 中文 🦊" [ref=f2e${900 + i}]`,
        );
      else if (i % 3 === 1) lines.splice(position, 1);
      else lines[position] = `- button "Changed ${i}" [ref=e${800 + i}]`;
      text = lines.join("\n");
      known = reconstruct(known, capture(history, text));
      expect(known).toBe(text);
    }
  });

  it("does not advance a baseline when a response is not delivered", () => {
    const history = new SnapshotHistory();
    capture(history, fixture, { deliver: false });
    expect(capture(history, fixture)).toContain("mode=full");
    const changed = fixture.replace("Item 10", "Updated 10");
    capture(history, changed, { deliver: false });
    expect(capture(history, fixture)).toContain("mode=unchanged");
    const next = capture(history, changed);
    expect(reconstruct(fixture, next)).toBe(changed);
  });

  it("never treats a truncated view as a complete baseline", () => {
    const history = new SnapshotHistory();
    for (let i = 0; i < 2; i++) {
      const partial = capture(history, fixture, { max: 200 });
      expect(partial).toContain("mode=partial baseline=none");
      expect(partial).toContain("cut");
      expect(partial).not.toContain("mode=unchanged");
    }
    expect(capture(history, fixture)).toContain("mode=full");
  });

  it("counts headers and truncation notices inside every read budget", () => {
    for (const max of [1, 10, 50, 200, fixture.length, fixture.length + 20]) {
      const history = new SnapshotHistory();
      const first = capture(history, fixture, { max });
      expect(first.length).toBeLessThanOrEqual(max);
      expect(capture(history, fixture, { max })).not.toContain(
        "mode=unchanged",
      );
    }
  });

  it("keeps a prior baseline when a partial response is entirely omitted", () => {
    const history = new SnapshotHistory();
    capture(history, fixture, { max: 6000 });
    capture(history, fixture.repeat(10), { max: 6000, deliver: false });
    expect(capture(history, fixture, { max: 6000 })).toContain(
      "mode=unchanged",
    );
    capture(history, fixture.repeat(10), { max: 6000 });
    expect(capture(history, fixture, { max: 6000 })).toContain("mode=full");
  });

  it("isolates clients, documents, views and budgets", () => {
    const history = new SnapshotHistory();
    capture(history, fixture);
    for (const options of [
      { document: "doc2" },
      { view: "interactive" },
      { view: "depth2" },
      { view: "scope:main" },
      { max: 70_000 },
    ]) {
      expect(capture(history, fixture, options)).toContain("mode=full");
      expect(capture(history, fixture, options)).toContain("mode=unchanged");
    }
    expect(capture(new SnapshotHistory(), fixture)).toContain("mode=full");
    expect(capture(history, fixture)).toContain("mode=unchanged");
  });

  it("expires and bounds the LRU by both count and stored characters", () => {
    let now = 1000;
    const history = new SnapshotHistory(() => now);
    capture(history, fixture);
    now += SNAPSHOT_HISTORY_LIMITS.ageMs;
    expect(capture(history, fixture)).toContain("mode=full");
    for (let i = 0; i < SNAPSHOT_HISTORY_LIMITS.views; i++)
      capture(history, fixture, { view: `view${i}` });
    expect(capture(history, fixture)).toContain("mode=full");
    const large = "x".repeat(70_000);
    for (let i = 0; i < 5; i++) capture(history, large, { view: `large${i}` });
    expect(capture(history, large, { view: "large0" })).toContain("mode=full");
    history.clear();
    expect(capture(history, large, { view: "large0" })).toContain("mode=full");
  });

  it("falls back to a full snapshot when a splice would be larger", () => {
    const history = new SnapshotHistory();
    capture(history, fixture);
    const changed = fixture.split("\n").reverse().join("\n");
    const result = capture(history, changed);
    expect(result).toContain("mode=full");
    expect(reconstruct(fixture, result)).toBe(changed);
  });
});

describe("document identity", () => {
  function fakePage() {
    return Object.assign(new EventEmitter(), {
      url: () => "https://example.test/same",
    }) as unknown as Page;
  }

  it("changes on same-URL reload, iframe navigation, detach, close and reattach", () => {
    const page = fakePage();
    let previous = snapshotDocument(page);
    expect(snapshotDocument(page)).toBe(previous);
    for (const event of ["framenavigated", "framedetached", "close"]) {
      (page as unknown as EventEmitter).emit(event);
      const current = snapshotDocument(page);
      expect(current).not.toBe(previous);
      previous = current;
    }
    expect(snapshotDocument(fakePage())).not.toBe(previous);
  });
});
