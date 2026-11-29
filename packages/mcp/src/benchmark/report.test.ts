import { describe, expect, it } from "vitest";

import {
  buildReport,
  createSchedule,
  renderReportMarkdown,
  type ReportTrial,
  type TrialPlan,
  wilsonInterval,
} from "./report";

const tasks = [
  { id: "inventory", family: "table" },
  { id: "form", family: "workflow" },
  { id: "reload", family: "navigation" },
  { id: "status", family: "async" },
  { id: "recovery", family: "recovery" },
  { id: "tabs", family: "multi-tab" },
];

function result(
  plan: TrialPlan,
  changes: Partial<ReportTrial> = {},
): ReportTrial {
  return {
    ...plan,
    kind: "agent",
    model: "explicit-test-model",
    provider: "test-provider",
    resolvedModels: ["test-model-pinned-v1"],
    fixtureSha256: "a".repeat(64),
    promptSha256: "b".repeat(64),
    browserVersion: "test-browser-1.0",
    success: true,
    stopReason: "completed",
    latencyMs: plan.arm === "full" ? 200 : 180,
    turns: 4,
    toolCalls: 3,
    toolErrors: 0,
    recoveryCalls: 0,
    outputUtf16: plan.arm === "full" ? 2000 : 250,
    usage: {
      inputTokens: plan.arm === "full" ? 200 : 100,
      outputTokens: 20,
      cacheReadTokens: 50,
      cacheWriteTokens: 20,
      complete: true,
    },
    costUsd: null,
    grade: {
      passed: true,
      checks: [{ name: "exact final state", passed: true }],
    },
    ...changes,
  };
}

const smallOptions = (schedule: TrialPlan[]) => ({
  schedule,
  seed: 812,
  minimumTaskFamilies: 2,
  minimumPairs: 1,
  bootstrapSamples: 100,
});

describe("paired benchmark schedule", () => {
  it("reproduces seeded ordering and pairs identical data with distinct trials", () => {
    const options = { tasks, repeats: 5, seed: 71 };
    const schedule = createSchedule(options);
    expect(schedule).toEqual(createSchedule(options));
    expect(schedule).not.toEqual(createSchedule({ ...options, seed: 72 }));
    expect(schedule).toHaveLength(60);
    expect(new Set(schedule.map((trial) => trial.id)).size).toBe(60);
    const firstArms = schedule.filter((_, index) => index % 2 === 0);
    expect(firstArms.filter((trial) => trial.arm === "full")).toHaveLength(15);
    for (let index = 0; index < schedule.length; index += 2) {
      const [first, second] = schedule.slice(index, index + 2);
      expect(first.pairId).toBe(second.pairId);
      expect(first.taskSeed).toBe(second.taskSeed);
      expect(first.taskId).toBe(second.taskId);
      expect(first.arm).not.toBe(second.arm);
      expect(first.order).toBe(index);
      expect(second.order).toBe(index + 1);
    }
    for (const task of tasks) {
      const taskFirsts = firstArms.filter((trial) => trial.taskId === task.id);
      const firstFull = taskFirsts.filter(
        (trial) => trial.arm === "full",
      ).length;
      expect(Math.abs(firstFull - (5 - firstFull))).toBe(1);
      expect(new Set(taskFirsts.map((trial) => trial.taskSeed)).size).toBe(5);
    }
  });

  it("counterbalances every task exactly with an even repeat count", () => {
    const firstArms = createSchedule({ tasks, repeats: 4, seed: 0 }).filter(
      (_, index) => index % 2 === 0,
    );
    for (const task of tasks) {
      expect(
        firstArms.filter(
          (trial) => trial.taskId === task.id && trial.arm === "full",
        ),
      ).toHaveLength(2);
    }
  });

  it("rejects invalid or ambiguous run plans", () => {
    expect(() => createSchedule({ tasks, repeats: 0, seed: 1 })).toThrow();
    expect(() => createSchedule({ tasks, repeats: 1.2, seed: 1 })).toThrow();
    expect(() => createSchedule({ tasks, repeats: 1, seed: -1 })).toThrow();
    expect(() => createSchedule({ tasks: [], repeats: 1, seed: 1 })).toThrow();
    expect(() =>
      createSchedule({ tasks: [tasks[0], tasks[0]], repeats: 1, seed: 1 }),
    ).toThrow();
  });
});

describe("benchmark statistical reporting", () => {
  it("keeps every error and timeout in the success denominator", () => {
    const schedule = createSchedule({ tasks, repeats: 1, seed: 7 });
    const trials = schedule.map((trial) => result(trial));
    const failed = trials.find((trial) => trial.arm === "delta")!;
    failed.success = false;
    failed.stopReason = "timeout";
    failed.grade = { passed: false };
    failed.toolErrors = 2;
    const report = buildReport(trials, smallOptions(schedule));
    expect(report.arms.delta.attempted).toBe(6);
    expect(report.arms.delta.successes).toBe(5);
    expect(report.arms.delta.failures).toBe(1);
    expect(report.arms.delta.stopReasons.timeout).toBe(1);
    expect(report.arms.delta.totalToolErrors).toBe(2);
    expect(report.paired.fullOnlySuccess).toBe(1);
    expect(report.paired.allAttemptedPairs.pairs).toBe(6);
    expect(report.paired.bothSuccessfulPairs.pairs).toBe(5);
    expect(report.paired.successDifference).toBeCloseTo(-1 / 6);
  });

  it("counts cached input once and preserves unknown costs", () => {
    const schedule = createSchedule({ tasks, repeats: 1, seed: 7 });
    const report = buildReport(
      schedule.map((trial) => result(trial)),
      smallOptions(schedule),
    );
    expect(report.arms.full.inputTokens).toBe(1200);
    expect(report.arms.full.cacheReadTokens).toBe(300);
    expect(report.arms.full.cacheWriteTokens).toBe(120);
    expect(report.arms.full.outputTokens).toBe(120);
    expect(report.arms.full.costUsd).toBeNull();
    expect(report.arms.full.costPerSuccessfulCompletion).toBeNull();
    expect(report.arms.full.inputTokensPerSuccessfulCompletion).toBe(200);
    expect(report.paired.allAttemptedPairs.inputTokenReduction).toBe(0.5);
    expect(report.paired.bothSuccessfulPairs.inputTokenReduction).toBe(0.5);
    expect(report.paired.allAttemptedPairs.latencyReduction).toBeCloseTo(0.1);
  });

  it("never derives a win or a total cost from partial or impossible API usage", () => {
    const schedule = createSchedule({ tasks, repeats: 1, seed: 7 });
    const trials = schedule.map((trial) => result(trial, { costUsd: 0.25 }));
    const delta = trials.find((trial) => trial.arm === "delta")!;
    delta.usage.complete = false;
    const report = buildReport(trials, smallOptions(schedule));
    expect(report.arms.delta.inputTokens).toBeNull();
    expect(report.arms.delta.costUsd).toBeNull();
    expect(report.arms.delta.costPerSuccessfulCompletion).toBeNull();
    expect(report.arms.delta.inputTokensPerSuccessfulCompletion).toBeNull();
    expect(report.arms.full.costUsd).toBe(1.5);
    expect(report.arms.delta.unknownUsageTrials).toBe(1);
    expect(report.paired.allAttemptedPairs.inputTokenReduction).toBeNull();
    expect(report.verdict).toBe("inconclusive");
    expect(report.reasons.join(" ")).toContain("usage is unknown");
    delta.usage.complete = true;
    delta.usage.cacheReadTokens = 1000;
    expect(
      buildReport(trials, smallOptions(schedule)).arms.delta.inputTokens,
    ).toBeNull();
  });

  it("does not hide missing scheduled trials or duplicate retry selections", () => {
    const schedule = createSchedule({ tasks, repeats: 1, seed: 7 });
    const trials = schedule.map((trial) => result(trial));
    const partial = buildReport(trials.slice(1), smallOptions(schedule));
    expect(partial.sample.plannedTrials).toBe(12);
    expect(partial.sample.attemptedTrials).toBe(11);
    expect(partial.sample.missingIds).toEqual([schedule[0].id]);
    expect(partial.sample.completePairs).toBe(5);
    expect(partial.verdict).toBe("inconclusive");
    const duplicated = buildReport(
      [...trials, trials[0]],
      smallOptions(schedule),
    );
    expect(duplicated.sample.attemptedTrials).toBe(13);
    expect(duplicated.sample.duplicateIds).toEqual([trials[0].id]);
    expect(duplicated.sample.completePairs).toBe(5);
    expect(duplicated.verdict).toBe("inconclusive");
  });

  it("charges failed-attempt tokens and costs to each successful completion", () => {
    const schedule = createSchedule({ tasks, repeats: 1, seed: 7 });
    const trials = schedule.map((trial) =>
      result(trial, { costUsd: trial.arm === "full" ? 0.3 : 0.05 }),
    );
    const failed = trials.find((trial) => trial.arm === "delta")!;
    failed.success = false;
    failed.grade = { passed: false };
    const report = buildReport(trials, smallOptions(schedule));
    expect(report.arms.delta.inputTokens).toBe(600);
    expect(report.arms.delta.successes).toBe(5);
    expect(report.arms.delta.inputTokensPerSuccessfulCompletion).toBe(120);
    expect(report.arms.delta.costPerSuccessfulCompletion).toBeCloseTo(0.06);
    expect(report.arms.full.costPerSuccessfulCompletion).toBeCloseTo(0.3);
    expect(renderReportMarkdown(report)).toContain(
      "including failed-attempt costs",
    );
    for (const trial of trials.filter((trial) => trial.arm === "delta")) {
      trial.success = false;
      trial.grade = { passed: false };
    }
    const none = buildReport(trials, smallOptions(schedule));
    expect(none.arms.delta.inputTokensPerSuccessfulCompletion).toBeNull();
    expect(none.arms.delta.costPerSuccessfulCompletion).toBeNull();
  });

  it("reports every planned task, its failed trials, and its paired outcomes", () => {
    const schedule = createSchedule({
      tasks: tasks.slice(0, 3),
      repeats: 2,
      seed: 7,
    });
    const trials = schedule
      .filter((trial) => trial.taskId !== "reload")
      .map((trial) => result(trial));
    const failed = trials.find(
      (trial) => trial.taskId === "inventory" && trial.arm === "delta",
    )!;
    failed.success = false;
    failed.grade = { passed: false };
    const report = buildReport(trials, smallOptions(schedule));
    expect(report.perTask).toHaveLength(3);
    const inventory = report.perTask.find(
      (task) => task.taskId === "inventory",
    )!;
    expect(inventory.taskFamily).toBe("table");
    expect(inventory.plannedTrials).toBe(4);
    expect(inventory.attemptedTrials).toBe(4);
    expect(inventory.completePairs).toBe(2);
    expect(inventory.arms.full.successes).toBe(2);
    expect(inventory.arms.delta.successes).toBe(1);
    expect(inventory.arms.delta.failures).toBe(1);
    expect(inventory.arms.delta.inputTokensPerSuccessfulCompletion).toBe(200);
    expect(inventory.fullOnlySuccess).toBe(1);
    expect(inventory.bothSuccess).toBe(1);
    expect(inventory.pairedSuccessDifference).toBe(-0.5);
    const absent = report.perTask.find((task) => task.taskId === "reload")!;
    expect(absent.plannedTrials).toBe(4);
    expect(absent.attemptedTrials).toBe(0);
    expect(absent.arms.full.inputTokens).toBeNull();
    expect(absent.pairedSuccessDifference).toBeNull();
    expect(
      report.perTask.reduce(
        (total, task) => total + task.arms.delta.successes,
        0,
      ),
    ).toBe(report.arms.delta.successes);
    const markdown = renderReportMarkdown(report);
    expect(markdown).toContain("## Per-task results");
    expect(markdown).toContain("| inventory | 2/2 | 1/2 | 2 | -50.0% |");
    expect(markdown).toContain("| reload | 0/0 | 0/0 | 0 |");
  });

  it("does not count setup-only records as agent successes even with fabricated passing grades", () => {
    const schedule = createSchedule({ tasks, repeats: 20, seed: 71 });
    const trials = schedule.map((trial) =>
      result(trial, { turns: 0, resolvedModels: [] }),
    );
    const report = buildReport(trials, smallOptions(schedule));
    expect(report.arms.full.successes).toBe(0);
    expect(report.arms.delta.successes).toBe(0);
    expect(report.arms.full.failures).toBe(120);
    expect(report.paired.bothFailed).toBe(120);
    expect(report.verdict).toBe("inconclusive");
    expect(report.reasons.join(" ")).toContain("no model response");
  });

  it.each(["fixtureSha256", "promptSha256", "browserVersion"] as const)(
    "rejects paired %s drift while retaining both attempted trials",
    (field) => {
      const schedule = createSchedule({ tasks, repeats: 1, seed: 7 });
      const trials = schedule.map((trial) => result(trial));
      trials[0][field] =
        field === "browserVersion" ? "test-browser-2.0" : "c".repeat(64);
      const report = buildReport(trials, smallOptions(schedule));
      expect(report.sample.attemptedTrials).toBe(12);
      expect(report.sample.completePairs).toBe(5);
      expect(report.sample.identityMismatches).toEqual([
        { pairId: trials[0].pairId, fields: [field] },
      ]);
      expect(report.reasons.join(" ")).toContain(
        "different fixture, prompt, or browser identities",
      );
      expect(report.verdict).toBe("inconclusive");
    },
  );

  it.each(["fixtureSha256", "promptSha256", "browserVersion"] as const)(
    "requires %s provenance for model-driven trials",
    (field) => {
      const schedule = createSchedule({ tasks, repeats: 1, seed: 7 });
      const trials = schedule.map((trial) => result(trial));
      trials[0][field] = null;
      const report = buildReport(trials, smallOptions(schedule));
      expect(report.sample.missingIdentityIds).toEqual([trials[0].id]);
      expect(report.sample.completePairs).toBe(5);
      expect(report.verdict).toBe("inconclusive");
      expect(report.reasons.join(" ")).toContain(
        "lack valid fixture, prompt, or browser identities",
      );
    },
  );

  it("checks pairing metadata and does not mix models", () => {
    const schedule = createSchedule({ tasks, repeats: 1, seed: 7 });
    const trials = schedule.map((trial) => result(trial));
    trials[0].taskSeed++;
    trials[2].model = "different-model";
    const report = buildReport(trials, smallOptions(schedule));
    expect(report.sample.mismatchedIds).toEqual([trials[0].id]);
    expect(report.sample.completePairs).toBe(4);
    expect(report.reasons.join(" ")).toContain("mixed models cannot be pooled");
    expect(report.verdict).toBe("inconclusive");
  });

  it("does not pool different resolved model versions behind one requested alias", () => {
    const schedule = createSchedule({ tasks, repeats: 20, seed: 71 });
    const trials = schedule.map((trial) => result(trial));
    trials[0].resolvedModels = ["test-model-pinned-v1", "test-model-pinned-v2"];
    const report = buildReport(trials, smallOptions(schedule));
    expect(report.verdict).toBe("inconclusive");
    expect(report.resolvedModels).toHaveLength(2);
    expect(report.reasons.join(" ")).toContain("different models");
    trials[0].resolvedModels = [];
    expect(
      buildReport(trials, smallOptions(schedule)).reasons.join(" "),
    ).toContain("lack resolved model identifiers");
  });

  it("does not declare two completely failing arms non-inferior", () => {
    const schedule = createSchedule({ tasks, repeats: 20, seed: 71 });
    const trials = schedule.map((trial) =>
      result(trial, { success: false, grade: { passed: false } }),
    );
    const report = buildReport(trials, smallOptions(schedule));
    expect(report.arms.full.failures).toBe(120);
    expect(report.arms.delta.failures).toBe(120);
    expect(report.verdict).toBe("inconclusive");
    expect(report.reasons.join(" ")).toContain(
      "full-snapshot arm completed no tasks",
    );
  });

  it("fails claimed success when the exact-state or side-effect audit failed", () => {
    const schedule = createSchedule({ tasks, repeats: 1, seed: 7 });
    const trials = schedule.map((trial) => result(trial));
    const delta = trials.find((trial) => trial.arm === "delta")!;
    delta.grade = {
      passed: false,
      checks: [{ name: "no unrelated row changed", passed: false }],
    };
    const report = buildReport(trials, smallOptions(schedule));
    expect(report.arms.delta.successes).toBe(5);
    expect(report.arms.delta.stateGradeFailures).toBe(1);
    expect(report.arms.delta.failedChecks["no unrelated row changed"]).toBe(1);
    expect(report.paired.fullOnlySuccess).toBe(1);
    expect(report.reasons.join(" ")).toContain("counted as failures");
    expect(report.verdict).toBe("inconclusive");
    delta.grade = undefined;
    expect(
      buildReport(trials, smallOptions(schedule)).arms.delta.missingStateGrades,
    ).toBe(1);
  });

  it("labels scripted trajectories as harness validation even when every grade passes", () => {
    const schedule = createSchedule({ tasks, repeats: 20, seed: 71 });
    const trials = schedule.map((trial) => result(trial, { kind: "scripted" }));
    const report = buildReport(trials, smallOptions(schedule));
    expect(report.kind).toBe("scripted");
    expect(report.verdict).toBe("inconclusive");
    expect(report.reasons.join(" ")).toContain(
      "not agent-performance evidence",
    );
    expect(renderReportMarkdown(report)).toContain("Run kind: scripted");
  });

  it("does not turn many repeats of one task family into task diversity", () => {
    const schedule = createSchedule({
      tasks: tasks.slice(0, 1),
      repeats: 100,
      seed: 71,
    });
    const report = buildReport(
      schedule.map((trial) => result(trial)),
      smallOptions(schedule),
    );
    expect(report.sample.completePairs).toBe(100);
    expect(report.sample.pairedTaskFamilies).toBe(1);
    expect(report.paired.successDifferenceTaskCluster95).toBeNull();
    expect(report.verdict).toBe("inconclusive");
    expect(report.reasons.join(" ")).toContain("Only 1 task families");
  });

  it("retains finite-sample uncertainty when all small-sample successes are identical", () => {
    const schedule = createSchedule({ tasks, repeats: 1, seed: 71 });
    const report = buildReport(
      schedule.map((trial) => result(trial)),
      smallOptions(schedule),
    );
    expect(report.paired.successDifferenceTaskCluster95).toEqual({
      low: 0,
      high: 0,
    });
    expect(report.paired.successDifferenceConservative95!.low).toBeLessThan(
      -0.05,
    );
    expect(report.paired.successDifferenceConservative95!.high).toBeGreaterThan(
      0.05,
    );
    expect(report.verdict).toBe("inconclusive");
  });

  it("can report a suite-scoped result only after all predeclared checks pass", () => {
    const schedule = createSchedule({ tasks, repeats: 20, seed: 71 });
    const report = buildReport(
      schedule.map((trial) => result(trial)),
      { ...smallOptions(schedule), minimumPairs: 20, minimumTaskFamilies: 5 },
    );
    expect(report.paired.successDifferenceConservative95!.low).toBeGreaterThan(
      -0.05,
    );
    expect(report.verdict).toBe("noninferior-with-lower-input");
    expect(report.reasons).toEqual([]);
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  });

  it("does not let cheap failed runs contaminate the both-success comparison", () => {
    const schedule = createSchedule({ tasks, repeats: 1, seed: 71 });
    const trials = schedule.map((trial) => result(trial));
    const fail = trials.find((trial) => trial.arm === "delta")!;
    fail.success = false;
    fail.grade = { passed: false };
    fail.usage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      complete: true,
    };
    const report = buildReport(trials, smallOptions(schedule));
    expect(report.paired.allAttemptedPairs.inputTokenReduction).toBeGreaterThan(
      0.5,
    );
    expect(report.paired.bothSuccessfulPairs.inputTokenReduction).toBe(0.5);
    expect(report.verdict).toBe("inconclusive");
  });

  it("produces deterministic bootstrap summaries and a standalone readable report", () => {
    const schedule = createSchedule({ tasks, repeats: 3, seed: 71 });
    const trials = schedule.map((trial) => result(trial));
    trials[0].success = false;
    trials[0].grade = { passed: false };
    const options = smallOptions(schedule);
    const report = buildReport(trials, options);
    expect(report).toEqual(buildReport(trials, options));
    const markdown = renderReportMarkdown(report);
    expect(markdown).toContain("not an upstream-versus-fork comparison");
    expect(markdown).toContain("All attempted trials");
    expect(markdown).toContain("Both trials passed");
    expect(markdown).toContain("Cost (USD, only with explicit prices)");
    expect(markdown).not.toContain("NaN");
    expect(markdown).not.toContain("undefined");
  });
});

describe("Wilson intervals", () => {
  it("handles zero, perfect and empty samples without invented certainty", () => {
    expect(wilsonInterval(0, 0)).toBeNull();
    expect(wilsonInterval(0, 10)!.low).toBeCloseTo(0);
    expect(wilsonInterval(0, 10)!.high).toBeCloseTo(0.2775328);
    expect(wilsonInterval(10, 10)!.low).toBeCloseTo(0.7224672);
    expect(wilsonInterval(10, 10)!.high).toBeCloseTo(1);
    expect(wilsonInterval(50, 100)!.low).toBeCloseTo(0.4038315);
    expect(wilsonInterval(50, 100)!.high).toBeCloseTo(0.5961685);
    expect(() => wilsonInterval(2, 1)).toThrow();
  });
});
