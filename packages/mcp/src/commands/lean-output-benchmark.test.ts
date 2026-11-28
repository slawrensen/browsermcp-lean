/**
 * Synthetic serializer/delta payload measurements. No browser is launched.
 * This is deliberately separate from lean-benchmark.test.ts, which requires
 * real Chromium and measures complete command-engine responses.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import { expect, it } from "vitest";

import { type AriaNode, render, takeSnapshot } from "@/commands/snapshot";
import { SnapshotHistory } from "@/commands/snapshot-history";

const ROWS = 80;
const OBSERVATIONS = 10;

type FixtureNode =
  | string
  | {
      role: string;
      ref: string;
      name?: string;
      children?: FixtureNode[];
    };

function fixture(): FixtureNode[] {
  let ref = 0;
  const node = (
    role: string,
    name?: string,
    children?: FixtureNode[],
  ): FixtureNode => ({
    role,
    ref: `e${++ref}`,
    ...(name ? { name } : {}),
    ...(children ? { children } : {}),
  });
  return [
    node("main", "Inventory", [
      node("heading", "System inventory"),
      node("status", undefined, [
        "Synchronization healthy. All assets are current.",
      ]),
      node(
        "table",
        "Managed assets",
        Array.from({ length: ROWS }, (_, index) => {
          const asset = `asset-${String(index + 1).padStart(3, "0")}`;
          return node("row", undefined, [
            node("rowheader", asset),
            node("cell", undefined, ["Production"]),
            node("cell", undefined, ["Linux 6"]),
            node("cell", undefined, ["Healthy"]),
            node("button", `Inspect ${asset}`),
          ]);
        }),
      ),
      node("paragraph", undefined, [
        "Controlled synthetic fixture. Unicode: café 🧑‍💻.",
      ]),
    ]),
  ];
}

function measure(text: string) {
  return {
    utf16CodeUnits: text.length,
    utf8Bytes: Buffer.byteLength(text, "utf8"),
    sha256: createHash("sha256").update(text, "utf8").digest("hex"),
  };
}

function series(texts: string[]) {
  return {
    responses: texts.map(measure),
    totalUtf16CodeUnits: texts.reduce((sum, value) => sum + value.length, 0),
    totalUtf8Bytes: texts.reduce(
      (sum, value) => sum + Buffer.byteLength(value, "utf8"),
      0,
    ),
  };
}

it("measures synthetic string normalization and revision-aware payloads without a browser", async () => {
  const raw = fixture();
  const page = {
    ariaSnapshotJSON: async () => structuredClone(raw),
  } as unknown as Page;
  const normalized = render(await takeSnapshot(page));
  // Reproduce the old mismatch at the serializer boundary: raw Playwright-style
  // string children were passed as though every child were an AriaNode.
  const unnormalized = render(raw as unknown as AriaNode[]);
  expect(unnormalized).toContain("undefined [0=");
  expect(normalized).not.toContain("undefined [0=");
  expect(normalized).toContain("text: Production");
  expect(normalized).toContain("Inspect asset-080");
  expect(normalized.length).toBeLessThan(unnormalized.length);

  const history = new SnapshotHistory();
  const observe = (text: string, full = false) => {
    const observation = history.prepare({
      document: "synthetic-document-1",
      view: "synthetic-full-view",
      max: 75_000,
      text,
      full,
    });
    observation.delivered?.();
    return observation.text;
  };
  const normal = Array.from({ length: OBSERVATIONS }, () => normalized);
  const delta = Array.from({ length: OBSERVATIONS }, () => observe(normalized));
  expect(delta[0]).toMatch(/^\[snapshot mode=full /);
  for (const result of delta.slice(1))
    expect(result).toMatch(/^\[snapshot mode=unchanged /);

  const changed = normalized.replace(
    "Synchronization healthy. All assets are current.",
    "Synchronization delayed. One asset needs attention.",
  );
  const changedDelta = observe(changed);
  expect(changedDelta).toMatch(/^\[snapshot mode=delta /);
  expect(changedDelta).toContain("One asset needs attention");
  expect(changedDelta.length).toBeLessThan(changed.length);
  const forcedFull = observe(changed, true);
  expect(forcedFull).toMatch(/^\[snapshot mode=full /);
  const replaced = normalized
    .split("\n")
    .map((line) => `replacement ${line}`)
    .join("\n");
  const fallback = observe(replaced);
  expect(fallback).toMatch(/^\[snapshot mode=full /);

  const normalSeries = series(normal);
  const deltaSeries = series(delta);
  expect(deltaSeries.totalUtf16CodeUnits).toBeLessThan(
    normalSeries.totalUtf16CodeUnits,
  );
  const report = {
    schemaVersion: 1,
    benchmark: "browsermcp-lean-synthetic-payloads-v1",
    scope:
      "Synthetic ARIA-like fixture; serializer and snapshot-history functions only; no browser or LLM",
    units: {
      utf16CodeUnits:
        "JavaScript string.length, not model tokens or Unicode code points",
      utf8Bytes: "Buffer.byteLength(text, 'utf8')",
      includes: "Rendered snapshot payload and history envelope",
      excludes:
        "Command acknowledgments, MCP JSON framing, tool schemas, browser execution, latency and task-success rates",
    },
    fixture: {
      sha256: createHash("sha256").update(JSON.stringify(raw)).digest("hex"),
      rows: ROWS,
      repeatedObservations: OBSERVATIONS,
      source:
        "Deterministically generated FixtureNode tree in lean-output-benchmark.test.ts; not a captured browser page",
    },
    scenarios: {
      normalization: {
        unnormalized: measure(unnormalized),
        normalized: measure(normalized),
      },
      unchanged: {
        normal: normalSeries,
        delta: deltaSeries,
        utf16CodeUnitReductionPercent:
          100 *
          (1 -
            deltaSeries.totalUtf16CodeUnits / normalSeries.totalUtf16CodeUnits),
      },
      smallChange: { normal: measure(changed), delta: measure(changedDelta) },
      explicitRefresh: measure(forcedFull),
      fullFallback: { normal: measure(replaced), delta: measure(fallback) },
    },
    limitations: [
      "This demonstrates deterministic payload-size mechanics; it is not end-to-end browser validation.",
      "Repeating an unchanged observation is favorable to delta output and is not representative of every browsing task.",
      "The old raw-string mismatch is reproduced at the renderer boundary, not by running the upstream server binary.",
      "Real Chromium fixture tests remain in lean-benchmark.test.ts and must pass separately.",
    ],
  };
  const reportPath = process.env.BROWSER_MCP_SYNTHETIC_BENCHMARK_PATH;
  if (reportPath) {
    if (!path.isAbsolute(reportPath))
      throw new Error("BROWSER_MCP_SYNTHETIC_BENCHMARK_PATH must be absolute");
    mkdirSync(path.dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
});
