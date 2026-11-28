/**
 * Controlled browser-output measurements, not an LLM or task-success benchmark.
 * Run with BROWSER_MCP_BENCHMARK_PATH=/absolute/path/report.json to save the
 * measurements. Without that variable this test writes no benchmark artifact.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type Harness, startHarness } from "@/commands/testing/harness";
import { startFixtureServer } from "@/testing/fixture-server";

const ROWS = 80;
const REPEATS = 10;
const READ_COMMAND = "snapshot --max all";
const DELTA_COMMAND = "snapshot --delta --max all";

function inventoryRows(prefix = "asset") {
  return Array.from({ length: ROWS }, (_, index) => {
    const number = String(index + 1).padStart(3, "0");
    return `<tr><th scope="row">${prefix}-${number}</th><td>Production</td><td>Linux 6</td><td>Healthy</td><td><button aria-label="Inspect ${prefix}-${number}">Inspect</button></td></tr>`;
  }).join("\n");
}

const FIXTURE_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Inventory benchmark</title></head>
<body>
<header><h1>System inventory</h1><nav aria-label="Sections"><a href="#inventory">Inventory</a><a href="#settings">Settings</a></nav></header>
<main id="inventory" aria-label="Inventory">
  <form aria-label="Search inventory"><label>Find assets <input type="search" name="query"></label><button type="button">Search</button></form>
  <p id="status" role="status">Synchronization healthy. All assets are current.</p>
  <table><caption>Managed assets</caption><thead><tr><th>Asset</th><th>Environment</th><th>Platform</th><th>Status</th><th>Action</th></tr></thead><tbody>${inventoryRows()}</tbody></table>
  <section id="settings" aria-label="Preferences"><h2>Preferences</h2><label><input type="checkbox" checked> Show healthy assets</label></section>
</main>
<footer>Controlled fixture. No external resources. Unicode: café 🧑‍💻.</footer>
</body></html>`;

type OutputMeasurement = {
  /** JavaScript string.length; this is not a tokenizer count. */
  utf16CodeUnits: number;
  utf8Bytes: number;
  sha256: string;
};

function measure(text: string): OutputMeasurement {
  return {
    utf16CodeUnits: text.length,
    utf8Bytes: Buffer.byteLength(text, "utf8"),
    sha256: createHash("sha256").update(text, "utf8").digest("hex"),
  };
}

function measureSeries(outputs: string[]) {
  return {
    responses: outputs.map(measure),
    totalUtf16CodeUnits: outputs.reduce((sum, text) => sum + text.length, 0),
    totalUtf8Bytes: outputs.reduce(
      (sum, text) => sum + Buffer.byteLength(text, "utf8"),
      0,
    ),
  };
}

function mode(text: string) {
  return /^\[snapshot\b[^\]\n]*\bmode=(full|delta|unchanged|partial)\b/m.exec(
    text,
  )?.[1];
}

function snapshotBody(text: string): string[] {
  const lines = text.split("\n");
  const header = lines.findIndex((line) => line.startsWith("[snapshot "));
  return lines.slice(header < 0 ? 1 : header + 1);
}

/** Independently reconstruct the wire-format splice against what was received. */
function applyDelta(baseline: string[], text: string): string[] {
  const body = snapshotBody(text);
  const splice = /^@@ start=(\d+) delete=(\d+) insert=(\d+) @@$/.exec(body[0]);
  expect(splice, text).not.toBeNull();
  const replacement = body.slice(1).map((line) => {
    expect(line.startsWith("+ ")).toBe(true);
    return line.slice(2);
  });
  expect(replacement).toHaveLength(Number(splice![3]));
  const reconstructed = [...baseline];
  reconstructed.splice(
    Number(splice![1]) - 1,
    Number(splice![2]),
    ...replacement,
  );
  return reconstructed;
}

let h: Harness;
let fixtures: Awaited<ReturnType<typeof startFixtureServer>>;
let nextApp = 0;

beforeAll(async () => {
  // Both helpers own their random ports and browser processes. Neither touches
  // a user's Chrome, their Browser MCP directory, or the production ports.
  [h, fixtures] = await Promise.all([
    startHarness(),
    startFixtureServer({ "/inventory": FIXTURE_HTML }),
  ]);
});

afterAll(async () => {
  await Promise.all([h?.close(), fixtures?.close()]);
});

async function openFixture(): Promise<{
  session: string;
  page: Page;
  tabId: number;
}> {
  const appId = `lean-benchmark-${++nextApp}`;
  const session = h.openSession(appId);
  const navigation = await h.call(
    session,
    `goto ${fixtures.url("/inventory")}`,
  );
  expect(navigation.isError).toBe(false);
  const tab = h.backend.tabs().find((candidate) => candidate.appId === appId);
  expect(tab).toBeDefined();
  return { session, page: h.backend.pageOf(tab!.tabId), tabId: tab!.tabId };
}

async function read(session: string, command: string) {
  const response = await h.call(session, command);
  expect(response.isError, response.text).toBe(false);
  return response.text;
}

describe("lean controlled-output benchmark", () => {
  it("measures fixed, changed and full-refresh observations on a real browser fixture", async () => {
    const { session, page } = await openFixture();
    const normal: string[] = [];
    const unchanged: string[] = [];

    for (let index = 0; index < REPEATS; index++) {
      normal.push(await read(session, READ_COMMAND));
    }
    expect(normal.every((text) => text === normal[0])).toBe(true);
    expect(normal[0]).toContain("asset-080");
    expect(normal[0]).not.toContain("… cut at");
    expect(mode(normal[0])).toBeUndefined();

    for (let index = 0; index < REPEATS; index++) {
      unchanged.push(await read(session, DELTA_COMMAND));
    }
    expect(mode(unchanged[0])).toBe("full");
    for (const result of unchanged.slice(1))
      expect(mode(result)).toBe("unchanged");

    await page.locator("#status").evaluate((element) => {
      element.textContent =
        "Synchronization delayed. One asset needs attention.";
    });
    const smallChangeDelta = await read(session, DELTA_COMMAND);
    const smallChangeFull = await read(session, READ_COMMAND);
    expect(mode(smallChangeDelta)).toBe("delta");
    expect(smallChangeDelta).toContain("One asset needs attention");
    expect(smallChangeDelta.length).toBeLessThan(smallChangeFull.length);
    expect(applyDelta(snapshotBody(unchanged[0]), smallChangeDelta)).toEqual(
      snapshotBody(smallChangeFull),
    );

    const explicitRefresh = await read(session, `${DELTA_COMMAND} --full`);
    expect(mode(explicitRefresh)).toBe("full");
    expect(explicitRefresh).toContain("asset-080");
    expect(mode(await read(session, DELTA_COMMAND))).toBe("unchanged");

    // Replace the entire observation with a different, larger document body.
    // It shares no useful tree prefix/suffix with the previous inventory.
    await page.locator("body").evaluate((element, rows) => {
      element.innerHTML = `<article aria-label="Incident review"><h1>Incident review</h1><table><caption>Replacement inventory</caption><tbody>${rows}</tbody></table><p>Review complete.</p></article>`;
    }, inventoryRows("replacement"));
    const largeChangeFallback = await read(session, DELTA_COMMAND);
    const largeChangeFull = await read(session, READ_COMMAND);
    expect(mode(largeChangeFallback)).toBe("full");
    expect(largeChangeFallback).toContain("replacement-080");
    expect(mode(await read(session, DELTA_COMMAND))).toBe("unchanged");

    const normalSeries = measureSeries(normal);
    const deltaSeries = measureSeries(unchanged);
    expect(deltaSeries.totalUtf16CodeUnits).toBeLessThan(
      normalSeries.totalUtf16CodeUnits,
    );
    expect(deltaSeries.totalUtf8Bytes).toBeLessThan(
      normalSeries.totalUtf8Bytes,
    );

    const reportPath = process.env.BROWSER_MCP_BENCHMARK_PATH;
    if (reportPath) {
      if (!path.isAbsolute(reportPath)) {
        throw new Error("BROWSER_MCP_BENCHMARK_PATH must be an absolute path");
      }
      const packageMetadata = JSON.parse(
        readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
      ) as {
        name: string;
        version: string;
        dependencies: Record<string, string>;
      };
      const report = {
        schemaVersion: 1,
        benchmark: "browsermcp-lean-controlled-observations-v1",
        scope:
          "Deterministic browser fixture output, no LLM calls or task-success evaluation",
        units: {
          utf16CodeUnits:
            "JavaScript string.length, not Unicode code points or model tokens",
          utf8Bytes: "Buffer.byteLength(text, 'utf8')",
          includes:
            "Complete returned MCP text, including command acknowledgments and delta metadata",
          excludes:
            "Input/tool-schema tokens, MCP JSON framing, setup/navigation responses, browser transport, elapsed-time claims",
        },
        fixture: {
          sha256: createHash("sha256")
            .update(FIXTURE_HTML, "utf8")
            .digest("hex"),
          rows: ROWS,
          externalResources: false,
          repeatedObservations: REPEATS,
          readLimit: 75_000,
        },
        runtime: {
          package: packageMetadata.name,
          packageVersion: packageMetadata.version,
          playwright: packageMetadata.dependencies["playwright-core"],
          node: process.version,
          browser: page.context().browser()?.version(),
          platform: process.platform,
          architecture: process.arch,
        },
        scenarios: {
          unchanged: {
            normalCommand: READ_COMMAND,
            deltaCommand: DELTA_COMMAND,
            normal: normalSeries,
            delta: deltaSeries,
            utf16CodeUnitReductionPercent:
              100 *
              (1 -
                deltaSeries.totalUtf16CodeUnits /
                  normalSeries.totalUtf16CodeUnits),
            utf8ByteReductionPercent:
              100 *
              (1 - deltaSeries.totalUtf8Bytes / normalSeries.totalUtf8Bytes),
          },
          smallChange: {
            description:
              "One status paragraph changes; all other DOM nodes survive",
            normal: measure(smallChangeFull),
            delta: measure(smallChangeDelta),
          },
          explicitRefresh: {
            description: "Forced full observation after the small change",
            output: measure(explicitRefresh),
          },
          largeChangeFallback: {
            description: "Entire body replaced with an incident-review table",
            normal: measure(largeChangeFull),
            fallback: measure(largeChangeFallback),
          },
        },
        limitations: [
          "This fixture does not estimate general-web completion rates, latency, or model-token savings.",
          "Normal snapshots are this fork's ordinary snapshot path after its text-normalization fix, not the old serialization bug.",
          "Repeated unchanged observations intentionally favor deltas; a full baseline and explicit refresh incur metadata overhead.",
          "Accessibility output and identifiers depend on the recorded browser and Playwright version.",
        ],
      };
      mkdirSync(path.dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
  });

  it("never reports unchanged when a same-label interactive element is replaced", async () => {
    const { session, page } = await openFixture();
    const before = await read(session, DELTA_COMMAND);
    expect(mode(before)).toBe("full");
    await page
      .getByRole("button", { name: "Inspect asset-001", exact: true })
      .evaluate((element) => {
        element.replaceWith(element.cloneNode(true));
      });
    const after = await read(session, DELTA_COMMAND);
    expect(mode(after)).toMatch(/^(full|delta)$/);
    expect(after).toContain("Inspect asset-001");
    expect(mode(await read(session, DELTA_COMMAND))).toBe("unchanged");
  });

  it("refreshes after a same-URL reload and keeps ordinary snapshot semantics", async () => {
    const { session, page } = await openFixture();
    const ordinaryBefore = await read(session, READ_COMMAND);
    await read(session, DELTA_COMMAND);
    expect(mode(await read(session, DELTA_COMMAND))).toBe("unchanged");
    await page.reload();
    const refreshed = await read(session, DELTA_COMMAND);
    expect(mode(refreshed)).toBe("full");
    const ordinaryAfter = await read(session, READ_COMMAND);
    expect(mode(ordinaryBefore)).toBeUndefined();
    expect(mode(ordinaryAfter)).toBeUndefined();
    for (const result of [ordinaryBefore, ordinaryAfter]) {
      expect(result).toContain("Inspect asset-080");
      expect(result).toContain("Synchronization healthy");
    }
    expect(mode(await read(session, DELTA_COMMAND))).toBe("unchanged");
  });

  it("does not borrow another session's baseline or confuse filtered views", async () => {
    const { session, tabId } = await openFixture();
    await read(session, DELTA_COMMAND);
    expect(mode(await read(session, DELTA_COMMAND))).toBe("unchanged");
    const second = h.openSession(`lean-benchmark-${++nextApp}`);
    await read(second, `tab select ${tabId}`);
    expect(mode(await read(second, DELTA_COMMAND))).toBe("full");
    expect(mode(await read(second, `${DELTA_COMMAND} -i`))).toBe("full");
    expect(mode(await read(second, `${DELTA_COMMAND} -i`))).toBe("unchanged");
    expect(mode(await read(second, `${DELTA_COMMAND} --depth 2`))).toBe("full");
  });

  it("does not promote an incomplete response to a delivered full baseline", async () => {
    const { session } = await openFixture();
    const partial = await read(session, "snapshot --delta --max 200");
    expect(partial).not.toContain("asset-080");
    expect(mode(partial)).toBe("partial");
    expect(mode(await read(session, "snapshot --delta --max 200"))).toBe(
      "partial",
    );
    const recovered = await read(session, DELTA_COMMAND);
    expect(mode(recovered)).toBe("full");
    expect(recovered).toContain("asset-080");
    expect(mode(await read(session, DELTA_COMMAND))).toBe("unchanged");
  });
});
