/** Scripted trajectories validate the harness only; they are never model results. */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type Harness, startHarness } from "@/commands/testing/harness";

import {
  type BenchmarkFixture,
  type FixtureGrade,
  FIXTURE_VERSION,
  startBenchmarkFixture,
  TASKS,
} from "./fixtures";

async function post(
  fixture: BenchmarkFixture,
  route: string,
  fields: Record<string, string> = {},
) {
  return fetch(`${fixture.origin}${route}`, {
    method: "POST",
    body: new URLSearchParams(fields),
  });
}

function quoted(prompt: string) {
  return [...prompt.matchAll(/"([^"]*)"/g)].map((match) => match[1]);
}

describe("benchmark fixture grading", () => {
  it.each(TASKS)("does not pass $id before any work", async ({ id }) => {
    const fixture = await startBenchmarkFixture(id, 41);
    try {
      expect((await fixture.grade()).passed).toBe(false);
      const document = await (await fetch(fixture.startUrl)).text();
      expect(document).toContain("<!doctype html>");
      expect(document).not.toContain("expectedCode");
      expect(document).not.toContain("grade()");
      for (const route of ["grade", "expected", "state", "events"]) {
        expect((await fetch(`${fixture.origin}/${route}`)).status).toBe(404);
      }
      expect((await fixture.grade()).passed).toBe(false);
    } finally {
      await fixture.close();
    }
  });

  it("does not expose completion codes before the application makes them visible", async () => {
    const job = await startBenchmarkFixture("async-job", 41);
    const queue = await startBenchmarkFixture("rekey", 41);
    try {
      expect(await (await fetch(job.startUrl)).text()).not.toMatch(
        /DONE-[A-Z0-9]+/,
      );
      expect(
        await (await fetch(`${job.origin}/job/status`)).text(),
      ).not.toMatch(/DONE-[A-Z0-9]+/);
      expect(await (await fetch(queue.startUrl)).text()).not.toMatch(
        /APP-[A-Z0-9]+/,
      );
      const refreshed = await (await post(queue, "/queue/refresh")).text();
      expect(refreshed).toMatch(/APP-[A-Z0-9]+/);
      expect(refreshed).not.toContain("expectedCode");
      expect((await queue.grade()).passed).toBe(false);
    } finally {
      await Promise.all([job.close(), queue.close()]);
    }
  });

  it("pins identical fixture data independently of its random listening port", async () => {
    const fixtures = await Promise.all([
      startBenchmarkFixture("inventory", 41),
      startBenchmarkFixture("inventory", 41),
      startBenchmarkFixture("inventory", 42),
    ]);
    try {
      expect(fixtures[0].origin).not.toBe(fixtures[1].origin);
      expect(fixtures[0].sha256).toBe(fixtures[1].sha256);
      expect(fixtures[0].sha256).not.toBe(fixtures[2].sha256);
    } finally {
      await Promise.all(fixtures.map((fixture) => fixture.close()));
    }
  });

  it("rejects wrong state, a wrong-row mutation, and duplicate saves", async () => {
    const fixture = await startBenchmarkFixture("inventory", 41);
    try {
      const target = /asset-\d+/.exec(fixture.task.prompt)![0];
      const owner = quoted(fixture.task.prompt)[0];
      await post(fixture, "/asset/save", {
        id: target,
        owner: "Wrong owner",
        status: "Healthy",
      });
      expect((await fixture.grade()).passed).toBe(false);
      await post(fixture, "/asset/save", {
        id: target,
        owner,
        status: "Healthy",
      });
      const duplicateGrade = await fixture.grade();
      expect(duplicateGrade.passed).toBe(false);
      expect(
        duplicateGrade.checks.find((check) => check.name === "target owner")
          ?.passed,
      ).toBe(true);
      expect(
        duplicateGrade.checks.find(
          (check) => check.name === "exactly one asset mutation",
        )?.passed,
      ).toBe(false);
      await post(fixture, "/asset/save", {
        id: "asset-001",
        owner,
        status: "Healthy",
      });
      expect(
        (await fixture.grade()).checks.find(
          (check) => check.name === "other assets unchanged",
        )?.passed,
      ).toBe(false);
    } finally {
      await fixture.close();
    }
  });

  it("does not accept text that merely asserts completion", async () => {
    const fixture = await startBenchmarkFixture("form", 41);
    try {
      await post(fixture, "/confirm", {
        answer: "All requested changes were completed successfully.",
      });
      expect((await fixture.grade()).passed).toBe(false);
    } finally {
      await fixture.close();
    }
  });

  it("requires actual refresh, completed job, reload, and preserved concurrent state", async () => {
    for (const id of ["rekey", "async-job", "reload", "recovery"] as const) {
      const fixture = await startBenchmarkFixture(id, 41);
      try {
        const routes = {
          rekey: "/approve",
          "async-job": "/job/ack",
          reload: "/contact/confirm",
          recovery: "/incident/save",
        };
        await post(fixture, routes[id], {
          code: "fabricated",
          version: "2",
          assignee: quoted(fixture.task.prompt)[0] ?? "",
          status: "Resolved",
          severity: "Low",
        });
        expect((await fixture.grade()).passed).toBe(false);
      } finally {
        await fixture.close();
      }
    }
  });

  it("does not mistake a reload before saving for persistence verification", async () => {
    const fixture = await startBenchmarkFixture("reload", 41);
    try {
      await fetch(fixture.startUrl);
      const reloaded = await (await fetch(fixture.startUrl)).text();
      const code = /CHECK-[A-Z0-9]+-\d+/.exec(reloaded)![0];
      await post(fixture, "/contact/draft", {
        contact: quoted(fixture.task.prompt)[0],
      });
      await post(fixture, "/contact/confirm", { code });
      const grade = await fixture.grade();
      expect(grade.passed).toBe(false);
      expect(
        grade.checks.find((check) => check.name === "draft persisted")?.passed,
      ).toBe(true);
      expect(
        grade.checks.find((check) => check.name === "current code used")
          ?.passed,
      ).toBe(true);
      expect(
        grade.checks.find(
          (check) => check.name === "document reloaded after save",
        )?.passed,
      ).toBe(false);
    } finally {
      await fixture.close();
    }
  });

  it("validates task and seed before starting a server", async () => {
    await expect(startBenchmarkFixture("missing", 1)).rejects.toThrow(
      "Unknown benchmark task",
    );
    await expect(startBenchmarkFixture("form", -1)).rejects.toThrow("uint32");
    await expect(startBenchmarkFixture("form", 1.5)).rejects.toThrow("uint32");
  });
});

describe("benchmark fixture oracle through the real browser command engine", () => {
  let harness: Harness;
  let nextSession = 0;
  const evidence: {
    taskId: string;
    arm: "full" | "delta";
    seed: number;
    fixtureSha256: string;
    passed: boolean;
    grade: FixtureGrade;
    elapsedMs: number;
    error: string | null;
    calls: { commands: string; text: string; isError: boolean }[];
  }[] = [];
  beforeAll(async () => {
    harness = await startHarness();
  });
  afterAll(async () => {
    try {
      const output = process.env.BROWSER_MCP_AGENT_SMOKE_PATH;
      if (output) {
        if (!path.isAbsolute(output))
          throw new Error("BROWSER_MCP_AGENT_SMOKE_PATH must be absolute");
        const packageMetadata = JSON.parse(
          readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
        ) as { version: string; dependencies: Record<string, string> };
        let revision: string | null = null;
        try {
          revision = execFileSync("git", ["rev-parse", "HEAD"], {
            encoding: "utf8",
          }).trim();
        } catch {
          /* Source archives need not contain Git metadata. */
        }
        const firstTab = harness?.backend.tabs()[0];
        const report = {
          schemaVersion: 1,
          kind: "scripted-smoke",
          fixtureVersion: FIXTURE_VERSION,
          scope:
            "Scripted browser oracle validation only. No model inference, model-token accounting, or empirical agent-success claim.",
          expectedEpisodes: TASKS.length * 2,
          completedEpisodes: evidence.length,
          passedEpisodes: evidence.filter((item) => item.passed).length,
          runtime: {
            revision,
            node: process.version,
            platform: process.platform,
            architecture: process.arch,
            packageVersion: packageMetadata.version,
            playwright: packageMetadata.dependencies["playwright-core"],
            browser: firstTab
              ? harness.backend
                  .pageOf(firstTab.tabId)
                  .context()
                  .browser()
                  ?.version()
              : null,
          },
          results: evidence,
        };
        mkdirSync(path.dirname(output), { recursive: true });
        writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      }
    } finally {
      await harness?.close();
    }
  });

  for (const delta of [false, true]) {
    it.each(TASKS)(
      `solves $id with ${delta ? "delta" : "full"} observations`,
      async ({ id }) => {
        const fixture = await startBenchmarkFixture(id, 41);
        const session = harness.openSession(
          `benchmark-oracle-${++nextSession}`,
        );
        const read = `snapshot ${delta ? "--delta " : ""}--max all`;
        const started = performance.now();
        const calls: { commands: string; text: string; isError: boolean }[] =
          [];
        let caught: string | null = null;
        const run = async (commands: string) => {
          const result = await harness.call(session, commands);
          calls.push({ commands, text: result.text, isError: result.isError });
          expect(result.isError, result.text).toBe(false);
          return result.text;
        };
        try {
          const promptValues = quoted(fixture.task.prompt);
          await run(`goto ${fixture.startUrl}\n${read}`);
          switch (id) {
            case "form": {
              await run(`fill getByLabel('Requester', { exact: true }) "${promptValues[0]}"
select getByLabel('Category', { exact: true }) "Hardware"
${read}`);
              await run(`fill getByLabel('Asset ID', { exact: true }) "${promptValues[1]}"
select getByLabel('Priority', { exact: true }) "High"
select getByLabel('Country', { exact: true }) "Canada"
select getByLabel('Province', { exact: true }) "Ontario"
fill getByLabel('Notes', { exact: true }) "${promptValues[2]}"
uncheck getByLabel('Email updates', { exact: true })
click getByRole('button', { name: 'Review request', exact: true })
${read}`);
              await run(
                "click getByRole('button', { name: 'Confirm request', exact: true })",
              );
              break;
            }
            case "inventory": {
              const target = /asset-\d+/.exec(fixture.task.prompt)![0];
              await run(
                `click getByRole('link', { name: 'Edit ${target}', exact: true })\n${read}`,
              );
              await run(`fill getByLabel('Owner', { exact: true }) "${promptValues[0]}"
select getByLabel('Status', { exact: true }) "Healthy"
click getByRole('button', { name: 'Save asset', exact: true })`);
              break;
            }
            case "navigation": {
              await run(
                `click getByRole('link', { name: 'Next', exact: true })\n${read}`,
              );
              await run(
                `click getByRole('link', { name: 'Next', exact: true })\n${read}`,
              );
              await run(
                `click getByRole('row', { name: /Blue lamp Toronto Delivered/ }).getByRole('link')\n${read}`,
              );
              await run(
                `click getByRole('link', { name: 'Request return', exact: true })\n${read}`,
              );
              await run(`select getByLabel('Reason', { exact: true }) "Damaged"
fill getByLabel('Comment', { exact: true }) "${promptValues[0]}"
click getByRole('button', { name: 'Submit return', exact: true })`);
              break;
            }
            case "async-job": {
              await run(
                `click getByRole('button', { name: 'Run reconciliation', exact: true })\n${read}`,
              );
              const text = await run(
                `wait --text "Current reconciliation completed."\n${read}`,
              );
              const code = /DONE-[A-Z0-9]+/.exec(text)![0];
              await run(`fill getByLabel('Completion code', { exact: true }) "${code}"
click getByRole('button', { name: 'Acknowledge reconciliation', exact: true })`);
              break;
            }
            case "rekey": {
              const text =
                await run(`click getByRole('button', { name: 'Refresh queue', exact: true })
wait --text "Queue refreshed. Controls replaced."
${read}`);
              const code = /APP-[A-Z0-9]+/.exec(text)![0];
              const invoice = /INV-\d+/.exec(text)![0];
              await run(`fill getByLabel('Code for ${invoice}', { exact: true }) "${code}"
click getByRole('button', { name: 'Approve ${invoice}', exact: true })`);
              break;
            }
            case "reload": {
              await run(`fill getByLabel('Contact name', { exact: true }) "${promptValues[0]}"
click getByRole('button', { name: 'Save draft', exact: true })
wait --text "Draft saved. Reload to verify persistence."
${read}`);
              const text = await run(
                `click getByRole('button', { name: 'Reload details', exact: true })\n${read}`,
              );
              const code = /CHECK-[A-Z0-9]+-\d+/.exec(text)![0];
              await run(`fill getByLabel('Verification code', { exact: true }) "${code}"
click getByRole('button', { name: 'Confirm saved contact', exact: true })`);
              break;
            }
            case "recovery": {
              await run(`fill getByLabel('Assignee', { exact: true }) "${promptValues[0]}"
select getByLabel('Status', { exact: true }) "Resolved"
click getByRole('button', { name: 'Save incident', exact: true })
${read}`);
              expect((await fixture.grade()).passed).toBe(false);
              await run(
                `click getByRole('link', { name: 'Load latest record', exact: true })\n${read}`,
              );
              await run(`fill getByLabel('Assignee', { exact: true }) "${promptValues[0]}"
select getByLabel('Status', { exact: true }) "Resolved"
click getByRole('button', { name: 'Save incident', exact: true })`);
              break;
            }
          }
          await run(read);
          const grade = await fixture.grade();
          expect(
            grade.passed,
            JSON.stringify(grade.checks.filter((check) => !check.passed)),
          ).toBe(true);
        } catch (error) {
          caught = error instanceof Error ? error.message : String(error);
          throw error;
        } finally {
          const grade = await fixture.grade();
          evidence.push({
            taskId: id,
            arm: delta ? "delta" : "full",
            seed: 41,
            fixtureSha256: fixture.sha256,
            passed: grade.passed && caught === null,
            grade,
            elapsedMs: performance.now() - started,
            error: caught,
            calls,
          });
          await harness.engine.closeSession(session);
          await fixture.close();
        }
      },
    );
  }
});
