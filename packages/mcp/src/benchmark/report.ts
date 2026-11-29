/**
 * Descriptive, paired reporting for a same-commit full-vs-delta ablation.
 * It never treats scripted harness checks or incomplete runs as agent evidence.
 */
export type SnapshotArm = "full" | "delta";

export type TrialPlan = {
  id: string;
  pairId: string;
  taskId: string;
  taskFamily: string;
  taskSeed: number;
  repeat: number;
  arm: SnapshotArm;
  order: number;
};

export type ReportTrial = TrialPlan & {
  kind: "agent" | "scripted";
  success: boolean;
  stopReason: string;
  model: string;
  provider: string;
  /** Exact model identifiers returned by successful provider responses. */
  resolvedModels?: string[];
  /** Paired task and runtime identities recorded before any model call. */
  fixtureSha256?: string | null;
  promptSha256?: string | null;
  browserVersion?: string | null;
  latencyMs: number;
  turns: number;
  toolCalls: number;
  toolErrors: number;
  recoveryCalls: number;
  outputUtf16: number;
  usage: {
    /** Total API input, including the cache-read/write subsets below. */
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    /** False if any request, including a failed/retried request, lacks usage. */
    complete: boolean;
  };
  /** Null unless all requests have known usage and explicitly supplied prices. */
  costUsd: number | null;
  /** An independent application-state grade, never the agent's completion text. */
  grade?: {
    passed: boolean;
    checks?: { name: string; passed: boolean }[];
  };
};

export type Interval = { low: number; high: number };
export type ScheduleOptions = {
  tasks: { id: string; family: string }[];
  repeats: number;
  seed: number;
};

/** Mulberry32: deterministic scheduling/statistics, not security randomness. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(input: T[], next: () => number): T[] {
  const result = [...input];
  for (let index = result.length - 1; index > 0; index--) {
    const other = Math.floor(next() * (index + 1));
    [result[index], result[other]] = [result[other], result[index]];
  }
  return result;
}

/**
 * Each pair has identical task data, but isolated browser/fixture state.
 * First arm alternates within every task, then whole pairs are shuffled.
 * With an odd repeat count the starting-arm imbalance is at most one per task.
 */
export function createSchedule(options: ScheduleOptions): TrialPlan[] {
  const { tasks, repeats, seed } = options;
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff)
    throw new Error("Schedule seed must be an unsigned 32-bit integer");
  if (!Number.isSafeInteger(repeats) || repeats < 1 || repeats > 10_000)
    throw new Error("Repeats must be an integer between 1 and 10000");
  if (
    tasks.length === 0 ||
    tasks.some((task) => !task.id.trim() || !task.family.trim()) ||
    new Set(tasks.map((task) => task.id)).size !== tasks.length
  )
    throw new Error(
      "Tasks must have unique non-empty IDs and non-empty families",
    );
  const next = random(seed);
  const pairs: Omit<TrialPlan, "order">[][] = [];
  const firstOffset = Math.floor(next() * 2);
  for (const [taskIndex, task] of shuffled(tasks, next).entries()) {
    const offset = (taskIndex + firstOffset) % 2;
    const usedSeeds = new Set<number>();
    for (let repeat = 0; repeat < repeats; repeat++) {
      let taskSeed: number;
      do taskSeed = Math.floor(next() * 0x100000000);
      while (usedSeeds.has(taskSeed));
      usedSeeds.add(taskSeed);
      const pairId = `${task.id}:${repeat}:${taskSeed}`;
      const arms: SnapshotArm[] =
        (repeat + offset) % 2 === 0 ? ["full", "delta"] : ["delta", "full"];
      pairs.push(
        arms.map((arm) => ({
          id: `${pairId}:${arm}`,
          pairId,
          taskId: task.id,
          taskFamily: task.family,
          taskSeed,
          repeat,
          arm,
        })),
      );
    }
  }
  return shuffled(pairs, next)
    .flat()
    .map((trial, order) => ({ ...trial, order }));
}

/** Wilson score interval; a perfect observed score still has uncertainty. */
export function wilsonInterval(
  successes: number,
  total: number,
  z = 1.959963984540054,
): Interval | null {
  if (
    !Number.isSafeInteger(total) ||
    !Number.isSafeInteger(successes) ||
    successes < 0 ||
    total < successes ||
    !Number.isFinite(z) ||
    z <= 0
  )
    throw new Error("Invalid binomial interval inputs");
  if (total === 0) return null;
  const proportion = successes / total;
  const z2 = z * z;
  const denominator = 1 + z2 / total;
  const center = (proportion + z2 / (2 * total)) / denominator;
  const half =
    (z *
      Math.sqrt((proportion * (1 - proportion) + z2 / (4 * total)) / total)) /
    denominator;
  return { low: Math.max(0, center - half), high: Math.min(1, center + half) };
}

const sum = (values: number[]) =>
  values.reduce((total, value) => total + value, 0);
const mean = (values: number[]) =>
  values.length ? sum(values) / values.length : null;
const validCount = (value: number) => Number.isSafeInteger(value) && value >= 0;
const validMetric = (value: number) => Number.isFinite(value) && value >= 0;
const successful = (trial: ReportTrial) =>
  trial.success &&
  trial.grade?.passed === true &&
  (trial.kind === "scripted" || trial.turns > 0);

const IDENTITY_FIELDS = [
  "fixtureSha256",
  "promptSha256",
  "browserVersion",
] as const;

function missingIdentity(trial: ReportTrial) {
  return (
    trial.kind === "agent" &&
    trial.turns > 0 &&
    IDENTITY_FIELDS.some((field) => {
      const value = trial[field];
      return (
        typeof value !== "string" ||
        (field === "browserVersion"
          ? !value.trim()
          : !/^[a-f0-9]{64}$/.test(value))
      );
    })
  );
}

function knownUsage(trial: ReportTrial) {
  const usage = trial.usage;
  return (
    usage.complete &&
    validCount(usage.inputTokens) &&
    validCount(usage.outputTokens) &&
    validCount(usage.cacheReadTokens) &&
    validCount(usage.cacheWriteTokens) &&
    usage.cacheReadTokens + usage.cacheWriteTokens <= usage.inputTokens
  );
}

function percentile(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const fraction = position - lower;
  return (
    sorted[lower] + (sorted[Math.ceil(position)] - sorted[lower]) * fraction
  );
}

function armSummary(trials: ReportTrial[]) {
  const successes = trials.filter(successful).length;
  const usageComplete = trials.length > 0 && trials.every(knownUsage);
  const knownCosts =
    usageComplete &&
    trials.every(
      (trial) => trial.costUsd !== null && validMetric(trial.costUsd),
    );
  const inputTokens = usageComplete
    ? sum(trials.map((trial) => trial.usage.inputTokens))
    : null;
  const costUsd = knownCosts
    ? sum(trials.map((trial) => trial.costUsd!))
    : null;
  const failedChecks: Record<string, number> = {};
  const stopReasons: Record<string, number> = {};
  for (const trial of trials) {
    stopReasons[trial.stopReason] = (stopReasons[trial.stopReason] ?? 0) + 1;
    for (const check of trial.grade?.checks ?? []) {
      if (!check.passed)
        failedChecks[check.name] = (failedChecks[check.name] ?? 0) + 1;
    }
  }
  return {
    attempted: trials.length,
    successes,
    failures: trials.length - successes,
    successRate: trials.length ? successes / trials.length : null,
    successWilson95: wilsonInterval(successes, trials.length),
    stateGradeFailures: trials.filter((trial) => trial.grade?.passed === false)
      .length,
    missingStateGrades: trials.filter((trial) => !trial.grade).length,
    failedChecks,
    stopReasons,
    meanLatencyMs: mean(trials.map((trial) => trial.latencyMs)),
    totalLatencyMs: sum(trials.map((trial) => trial.latencyMs)),
    totalTurns: sum(trials.map((trial) => trial.turns)),
    totalToolCalls: sum(trials.map((trial) => trial.toolCalls)),
    totalToolErrors: sum(trials.map((trial) => trial.toolErrors)),
    totalRecoveryCalls: sum(trials.map((trial) => trial.recoveryCalls)),
    totalOutputUtf16: sum(trials.map((trial) => trial.outputUtf16)),
    usageComplete,
    unknownUsageTrials: trials.filter((trial) => !knownUsage(trial)).length,
    inputTokens,
    meanInputTokens:
      inputTokens !== null && trials.length > 0
        ? inputTokens / trials.length
        : null,
    inputTokensPerSuccessfulCompletion:
      inputTokens !== null && successes > 0 ? inputTokens / successes : null,
    outputTokens: usageComplete
      ? sum(trials.map((trial) => trial.usage.outputTokens))
      : null,
    cacheReadTokens: usageComplete
      ? sum(trials.map((trial) => trial.usage.cacheReadTokens))
      : null,
    cacheWriteTokens: usageComplete
      ? sum(trials.map((trial) => trial.usage.cacheWriteTokens))
      : null,
    costUsd,
    costPerSuccessfulCompletion:
      costUsd !== null && successes > 0 ? costUsd / successes : null,
  };
}

type Pair = { full: ReportTrial; delta: ReportTrial };
type PairStatistic = (pairs: Pair[]) => number | null;

/** Resample task families as blocks; repeated seeds are not extra task families. */
function bootstrap(
  pairs: Pair[],
  statistic: PairStatistic,
  samples: number,
  seed: number,
): Interval | null {
  const families = new Map<string, Pair[]>();
  for (const pair of pairs) {
    const key = pair.full.taskFamily;
    const group = families.get(key) ?? [];
    group.push(pair);
    families.set(key, group);
  }
  const groups = [...families.values()];
  if (groups.length < 2 || statistic(pairs) === null) return null;
  const next = random(seed);
  const estimates: number[] = [];
  for (let index = 0; index < samples; index++) {
    const resample = groups.flatMap(
      () => groups[Math.floor(next() * groups.length)],
    );
    const estimate = statistic(resample);
    if (estimate === null || !Number.isFinite(estimate)) return null;
    estimates.push(estimate);
  }
  return {
    low: percentile(estimates, 0.025),
    high: percentile(estimates, 0.975),
  };
}

const successDifference: PairStatistic = (pairs) =>
  mean(
    pairs.map(
      (pair) => Number(successful(pair.delta)) - Number(successful(pair.full)),
    ),
  );

function pairedMetrics(pairs: Pair[], samples: number, seed: number) {
  const usageComplete =
    pairs.length > 0 &&
    pairs.every((pair) => knownUsage(pair.full) && knownUsage(pair.delta));
  const reduction =
    (read: (trial: ReportTrial) => number): PairStatistic =>
    (selection) => {
      const full = sum(selection.map((pair) => read(pair.full)));
      return full > 0
        ? 1 - sum(selection.map((pair) => read(pair.delta))) / full
        : null;
    };
  const inputReduction = reduction((trial) => trial.usage.inputTokens);
  const latencyReduction = reduction((trial) => trial.latencyMs);
  const outputReduction = reduction((trial) => trial.outputUtf16);
  return {
    pairs: pairs.length,
    usageComplete,
    meanFullInputTokens: usageComplete
      ? mean(pairs.map((pair) => pair.full.usage.inputTokens))
      : null,
    meanDeltaInputTokens: usageComplete
      ? mean(pairs.map((pair) => pair.delta.usage.inputTokens))
      : null,
    inputTokenReduction: usageComplete ? inputReduction(pairs) : null,
    inputTokenReductionCluster95: usageComplete
      ? bootstrap(pairs, inputReduction, samples, seed)
      : null,
    meanFullLatencyMs: mean(pairs.map((pair) => pair.full.latencyMs)),
    meanDeltaLatencyMs: mean(pairs.map((pair) => pair.delta.latencyMs)),
    latencyReduction: latencyReduction(pairs),
    latencyReductionCluster95: bootstrap(
      pairs,
      latencyReduction,
      samples,
      seed,
    ),
    outputUtf16Reduction: outputReduction(pairs),
  };
}

export type ReportOptions = {
  schedule: TrialPlan[];
  seed: number;
  minimumTaskFamilies?: number;
  minimumPairs?: number;
  bootstrapSamples?: number;
  /** Predeclared tolerated absolute success-rate loss; default five percentage points. */
  nonInferiorityMargin?: number;
};

/**
 * Planned IDs are authoritative. Duplicates, unplanned records and missing
 * records remain visible, and prevent an evidence claim instead of being dropped.
 */
export function buildReport(trials: ReportTrial[], options: ReportOptions) {
  const minimumTaskFamilies = options.minimumTaskFamilies ?? 5;
  const minimumPairs = options.minimumPairs ?? 20;
  const samples = options.bootstrapSamples ?? 2000;
  const margin = options.nonInferiorityMargin ?? 0.05;
  if (!Number.isSafeInteger(samples) || samples < 100 || samples > 100_000)
    throw new Error(
      "Bootstrap samples must be an integer between 100 and 100000",
    );
  if (!Number.isSafeInteger(minimumTaskFamilies) || minimumTaskFamilies < 2)
    throw new Error(
      "At least two task families are required for comparative inference",
    );
  if (!Number.isSafeInteger(minimumPairs) || minimumPairs < 1)
    throw new Error("Minimum pairs must be a positive integer");
  if (!Number.isFinite(margin) || margin < 0 || margin > 1)
    throw new Error("Non-inferiority margin must be between zero and one");
  const planned = new Map(options.schedule.map((trial) => [trial.id, trial]));
  const attempts = new Map<string, ReportTrial[]>();
  for (const trial of trials) {
    const existing = attempts.get(trial.id) ?? [];
    existing.push(trial);
    attempts.set(trial.id, existing);
  }
  const reasons: string[] = [];
  const missingIds = [...planned.keys()].filter((id) => !attempts.has(id));
  const unplannedIds = [...attempts.keys()].filter((id) => !planned.has(id));
  const duplicateIds = [...attempts]
    .filter(([, records]) => records.length !== 1)
    .map(([id]) => id);
  const mismatchedIds = trials
    .filter((trial) => {
      const plan = planned.get(trial.id);
      return (
        plan &&
        [
          "pairId",
          "taskId",
          "taskFamily",
          "taskSeed",
          "repeat",
          "arm",
          "order",
        ].some(
          (key) =>
            trial[key as keyof TrialPlan] !== plan[key as keyof TrialPlan],
        )
      );
    })
    .map((trial) => trial.id);
  const missingIdentityIds = trials
    .filter(missingIdentity)
    .map((trial) => trial.id);
  const identityMismatches: {
    pairId: string;
    fields: (typeof IDENTITY_FIELDS)[number][];
  }[] = [];
  const pairsById = new Map<string, ReportTrial[]>();
  for (const trial of trials) {
    const pair = pairsById.get(trial.pairId) ?? [];
    pair.push(trial);
    pairsById.set(trial.pairId, pair);
  }
  const pairs: Pair[] = [];
  for (const records of pairsById.values()) {
    if (records.length !== 2) continue;
    const full = records.find((trial) => trial.arm === "full");
    const delta = records.find((trial) => trial.arm === "delta");
    if (!full || !delta) continue;
    if (
      [full, delta].some(
        (trial) => !planned.has(trial.id) || mismatchedIds.includes(trial.id),
      )
    )
      continue;
    if (
      full.taskId !== delta.taskId ||
      full.taskFamily !== delta.taskFamily ||
      full.taskSeed !== delta.taskSeed ||
      full.repeat !== delta.repeat ||
      full.kind !== delta.kind ||
      full.model !== delta.model ||
      full.provider !== delta.provider
    )
      continue;
    const differentIdentities = IDENTITY_FIELDS.filter(
      (field) =>
        full[field] != null &&
        delta[field] != null &&
        full[field] !== delta[field],
    );
    if (differentIdentities.length) {
      identityMismatches.push({
        pairId: full.pairId,
        fields: differentIdentities,
      });
      continue;
    }
    if (missingIdentity(full) || missingIdentity(delta)) continue;
    pairs.push({ full, delta });
  }
  const families = new Set(pairs.map((pair) => pair.full.taskFamily));
  const kinds = new Set(trials.map((trial) => trial.kind));
  const models = new Set(
    trials.map((trial) => `${trial.provider}/${trial.model}`),
  );
  const resolvedModels = new Set(
    trials.flatMap((trial) => trial.resolvedModels ?? []),
  );
  const kind =
    kinds.size === 0 ? "empty" : kinds.size > 1 ? "mixed" : [...kinds][0];
  if (planned.size !== options.schedule.length)
    reasons.push("The planned schedule contains duplicate trial IDs.");
  if (missingIds.length)
    reasons.push(
      `${missingIds.length} planned trials have no result; the run is incomplete.`,
    );
  if (unplannedIds.length)
    reasons.push(`${unplannedIds.length} unplanned trial IDs were supplied.`);
  if (duplicateIds.length)
    reasons.push(
      `${duplicateIds.length} trial IDs have duplicate results; no best-of retry selection is permitted.`,
    );
  if (mismatchedIds.length)
    reasons.push(
      `${mismatchedIds.length} trial records do not match their planned task/seed/arm/order.`,
    );
  if (kind !== "agent")
    reasons.push(
      "Scripted or mixed/empty runs are harness validation, not agent-performance evidence.",
    );
  if (trials.some((trial) => trial.kind === "agent" && trial.turns === 0))
    reasons.push(
      "Some agent trials have no model response; setup-only records are failures and cannot establish agent-performance evidence.",
    );
  if (missingIdentityIds.length)
    reasons.push(
      `${missingIdentityIds.length} model-driven trials lack valid fixture, prompt, or browser identities; their pairs cannot be verified.`,
    );
  if (identityMismatches.length)
    reasons.push(
      `${identityMismatches.length} pairs have different fixture, prompt, or browser identities; those comparisons are invalid.`,
    );
  if (models.size !== 1)
    reasons.push(
      "A comparison requires one fixed provider and model; mixed models cannot be pooled.",
    );
  if (
    trials.some(
      (trial) =>
        trial.kind === "agent" &&
        trial.turns > 0 &&
        (!trial.resolvedModels?.length ||
          trial.resolvedModels.some((model) => !model.trim())),
    )
  )
    reasons.push(
      "Some model responses lack resolved model identifiers; the fixed-model comparison cannot be verified.",
    );
  if (resolvedModels.size > 1)
    reasons.push(
      "Provider responses resolved to different models; model versions cannot be pooled across turns or arms.",
    );
  if (trials.some((trial) => !trial.grade))
    reasons.push("Some trials lack independent application-state grades.");
  if (trials.some((trial) => trial.success && trial.grade?.passed !== true))
    reasons.push(
      "Claimed successes without a passing state grade are counted as failures.",
    );
  if (trials.some((trial) => !knownUsage(trial)))
    reasons.push(
      "API usage is unknown or invalid for some requests; token/cost win claims are unavailable.",
    );
  if (pairs.length * 2 !== trials.length)
    reasons.push("Not all attempted trials form valid full/delta pairs.");
  if (families.size < minimumTaskFamilies)
    reasons.push(
      `Only ${families.size} task families; ${minimumTaskFamilies} are required by this report's inference guardrail.`,
    );
  if (pairs.length < minimumPairs)
    reasons.push(
      `Only ${pairs.length} complete pairs; ${minimumPairs} are required by this report's inference guardrail.`,
    );
  const badMetrics = trials.filter(
    (trial) =>
      ![
        trial.latencyMs,
        trial.turns,
        trial.toolCalls,
        trial.toolErrors,
        trial.recoveryCalls,
        trial.outputUtf16,
      ].every(validMetric),
  );
  if (badMetrics.length)
    throw new Error("Trial metrics must be finite and non-negative");
  const arms = {
    full: armSummary(trials.filter((trial) => trial.arm === "full")),
    delta: armSummary(trials.filter((trial) => trial.arm === "delta")),
  };
  const taskFamilies = new Map<string, string>();
  for (const trial of [...options.schedule, ...trials]) {
    if (!taskFamilies.has(trial.taskId))
      taskFamilies.set(trial.taskId, trial.taskFamily);
  }
  const perTask = [...taskFamilies]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([taskId, taskFamily]) => {
      const taskTrials = trials.filter((trial) => trial.taskId === taskId);
      const taskPairs = pairs.filter((pair) => pair.full.taskId === taskId);
      return {
        taskId,
        taskFamily,
        plannedTrials: options.schedule.filter(
          (trial) => trial.taskId === taskId,
        ).length,
        attemptedTrials: taskTrials.length,
        completePairs: taskPairs.length,
        arms: {
          full: armSummary(taskTrials.filter((trial) => trial.arm === "full")),
          delta: armSummary(
            taskTrials.filter((trial) => trial.arm === "delta"),
          ),
        },
        pairedSuccessDifference: successDifference(taskPairs),
        fullOnlySuccess: taskPairs.filter(
          (pair) => successful(pair.full) && !successful(pair.delta),
        ).length,
        deltaOnlySuccess: taskPairs.filter(
          (pair) => !successful(pair.full) && successful(pair.delta),
        ).length,
        bothSuccess: taskPairs.filter(
          (pair) => successful(pair.full) && successful(pair.delta),
        ).length,
        bothFailed: taskPairs.filter(
          (pair) => !successful(pair.full) && !successful(pair.delta),
        ).length,
      };
    });
  if (arms.full.successes === 0)
    reasons.push(
      "The full-snapshot arm completed no tasks; two failing arms cannot establish a useful non-inferiority or efficiency win.",
    );
  const bothSuccess = pairs.filter(
    (pair) => successful(pair.full) && successful(pair.delta),
  );
  const pairedDelta = successDifference(pairs);
  const cluster95 = bootstrap(pairs, successDifference, samples, options.seed);
  // Simultaneous 97.5% Wilson intervals provide a conservative 95% difference
  // sensitivity interval. Unlike a bootstrap of all-zero paired differences,
  // it does not report certainty when all observed trials pass.
  const fullBound = wilsonInterval(
    pairs.filter((pair) => successful(pair.full)).length,
    pairs.length,
    2.241402727604947,
  );
  const deltaBound = wilsonInterval(
    pairs.filter((pair) => successful(pair.delta)).length,
    pairs.length,
    2.241402727604947,
  );
  const conservative95 =
    fullBound && deltaBound
      ? {
          low: deltaBound.low - fullBound.high,
          high: deltaBound.high - fullBound.low,
        }
      : null;
  const allPairs = pairedMetrics(pairs, samples, options.seed);
  const successfulPairs = pairedMetrics(
    bothSuccess,
    samples,
    options.seed ^ 0x51f15e,
  );
  let verdict:
    | "inconclusive"
    | "success-regression"
    | "noninferior-with-lower-input"
    | "noninferior-without-proven-input-savings" = "inconclusive";
  if (reasons.length === 0 && cluster95 && conservative95) {
    const low = Math.min(cluster95.low, conservative95.low);
    const high = Math.max(cluster95.high, conservative95.high);
    if (high < -margin) verdict = "success-regression";
    else if (low >= -margin) {
      verdict =
        allPairs.inputTokenReductionCluster95 &&
        allPairs.inputTokenReductionCluster95.low > 0
          ? "noninferior-with-lower-input"
          : "noninferior-without-proven-input-savings";
    } else
      reasons.push(
        "Success uncertainty overlaps the predeclared non-inferiority boundary; more evidence is needed.",
      );
  }
  return {
    schemaVersion: 1,
    benchmark: "browsermcp-lean-agent-benchmark-v1",
    comparison:
      "Same-commit full snapshots versus delta snapshots; not an upstream-versus-fork comparison.",
    kind,
    models: [...models],
    resolvedModels: [...resolvedModels],
    verdict,
    reasons,
    configuration: {
      seed: options.seed,
      minimumTaskFamilies,
      minimumPairs,
      bootstrapSamples: samples,
      nonInferiorityMargin: margin,
    },
    sample: {
      plannedTrials: options.schedule.length,
      attemptedTrials: trials.length,
      missingIds,
      unplannedIds,
      duplicateIds,
      mismatchedIds,
      missingIdentityIds,
      identityMismatches,
      completePairs: pairs.length,
      pairedTaskFamilies: families.size,
    },
    arms,
    perTask,
    paired: {
      fullOnlySuccess: pairs.filter(
        (pair) => successful(pair.full) && !successful(pair.delta),
      ).length,
      deltaOnlySuccess: pairs.filter(
        (pair) => !successful(pair.full) && successful(pair.delta),
      ).length,
      bothSuccess: bothSuccess.length,
      bothFailed: pairs.filter(
        (pair) => !successful(pair.full) && !successful(pair.delta),
      ).length,
      successDifference: pairedDelta,
      successDifferenceTaskCluster95: cluster95,
      successDifferenceConservative95: conservative95,
      allAttemptedPairs: allPairs,
      bothSuccessfulPairs: successfulPairs,
    },
    limitations: [
      "Controlled local tasks and this fixed model only; not WebArena, extension pairing/native-tab validation, authenticated-user workflows, or general-web evidence.",
      "Full API input includes retransmitted conversation history and cached input; cache counts are subsets, never extra input added a second time.",
      "All attempted trials, including errors and timeouts, remain in per-arm success denominators. Missing planned trials invalidate the comparison.",
      "Cost and input tokens per successful completion divide spending across all attempted trials, including failures, by independently graded successes; zero successes or unknown totals remain unknown.",
      "The paired efficiency summaries show all complete pairs and the both-success subset; failures can be cheap and must not be read as efficiency wins.",
      "Percentile bootstrap resamples whole task families. With few families it is unstable; repeats do not increase task diversity.",
      "Wilson intervals and the conservative success-difference interval are approximate binomial sensitivity bounds. No finite fixture suite establishes real-world non-inferiority.",
      "Input savings do not establish lower billed cost or wall time. Costs require explicit rates and complete provider usage; output characters are not model tokens.",
    ],
  };
}

export type BenchmarkReport = ReturnType<typeof buildReport>;

const decimal = (value: number | null, digits = 1) =>
  value === null ? "unknown" : value.toFixed(digits);
const percentage = (value: number | null) =>
  value === null ? "unknown" : `${(value * 100).toFixed(1)}%`;
const intervalText = (interval: Interval | null) =>
  interval
    ? `[${percentage(interval.low)}, ${percentage(interval.high)}]`
    : "unavailable";
const safeText = (value: string) =>
  value.replaceAll("|", "\\|").replaceAll("\n", " ");

export function renderReportMarkdown(report: BenchmarkReport): string {
  const { full, delta } = report.arms;
  const lines = [
    "# Browser MCP Lean agent benchmark",
    "",
    `**Verdict: ${report.verdict}.** Run kind: ${report.kind}.`,
    "",
    report.comparison,
    "",
    `Models: ${report.models.map(safeText).join(", ") || "none"}. Planned trials: ${report.sample.plannedTrials}; attempted: ${report.sample.attemptedTrials}; complete pairs: ${report.sample.completePairs}; task families: ${report.sample.pairedTaskFamilies}.`,
    "",
    "## All attempted trials",
    "",
    "| Metric | Full | Delta |",
    "| --- | ---: | ---: |",
    `| Independently graded success | ${full.successes}/${full.attempted} (${percentage(full.successRate)}) | ${delta.successes}/${delta.attempted} (${percentage(delta.successRate)}) |`,
    `| Success Wilson 95% interval | ${intervalText(full.successWilson95)} | ${intervalText(delta.successWilson95)} |`,
    `| State-grade failures | ${full.stateGradeFailures} | ${delta.stateGradeFailures} |`,
    `| API input tokens, including cached input | ${full.inputTokens ?? "unknown"} | ${delta.inputTokens ?? "unknown"} |`,
    `| API output tokens | ${full.outputTokens ?? "unknown"} | ${delta.outputTokens ?? "unknown"} |`,
    `| Cache-read input subset | ${full.cacheReadTokens ?? "unknown"} | ${delta.cacheReadTokens ?? "unknown"} |`,
    `| Cache-write input subset | ${full.cacheWriteTokens ?? "unknown"} | ${delta.cacheWriteTokens ?? "unknown"} |`,
    `| Mean elapsed time (ms) | ${decimal(full.meanLatencyMs)} | ${decimal(delta.meanLatencyMs)} |`,
    `| Tool calls / tool errors / recovery calls | ${full.totalToolCalls} / ${full.totalToolErrors} / ${full.totalRecoveryCalls} | ${delta.totalToolCalls} / ${delta.totalToolErrors} / ${delta.totalRecoveryCalls} |`,
    `| MCP text output (UTF-16 units) | ${full.totalOutputUtf16} | ${delta.totalOutputUtf16} |`,
    `| Cost (USD, only with explicit prices) | ${decimal(full.costUsd, 6)} | ${decimal(delta.costUsd, 6)} |`,
    `| Input tokens per successful completion, including failed-attempt usage | ${decimal(full.inputTokensPerSuccessfulCompletion)} | ${decimal(delta.inputTokensPerSuccessfulCompletion)} |`,
    `| USD per successful completion, including failed-attempt costs | ${decimal(full.costPerSuccessfulCompletion, 6)} | ${decimal(delta.costPerSuccessfulCompletion, 6)} |`,
    "",
    "## Paired comparison",
    "",
    `Delta minus full success: ${percentage(report.paired.successDifference)}. Task-family cluster bootstrap 95% interval: ${intervalText(report.paired.successDifferenceTaskCluster95)}. Conservative marginal sensitivity interval: ${intervalText(report.paired.successDifferenceConservative95)}.`,
    "",
    `Both passed: ${report.paired.bothSuccess}; full only: ${report.paired.fullOnlySuccess}; delta only: ${report.paired.deltaOnlySuccess}; both failed: ${report.paired.bothFailed}.`,
    "",
    "| Paired population | Pairs | Input-token reduction | Cluster 95% interval | Elapsed-time reduction | UTF-16 output reduction |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const [label, metrics] of [
    ["All complete attempted pairs", report.paired.allAttemptedPairs],
    ["Both trials passed", report.paired.bothSuccessfulPairs],
  ] as const) {
    lines.push(
      `| ${label} | ${metrics.pairs} | ${percentage(metrics.inputTokenReduction)} | ${intervalText(metrics.inputTokenReductionCluster95)} | ${percentage(metrics.latencyReduction)} | ${percentage(metrics.outputUtf16Reduction)} |`,
    );
  }
  lines.push(
    "",
    "Reductions are `1 − delta/full`; positive values favor delta. Missing API usage remains unknown. A short failed trajectory does not establish an efficiency improvement.",
    "",
    "## Per-task results",
    "",
    "| Task | Full success | Delta success | Valid pairs | Paired success difference | Mean input tokens (full / delta) | Mean elapsed ms (full / delta) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const task of report.perTask) {
    const fullTask = task.arms.full;
    const deltaTask = task.arms.delta;
    lines.push(
      `| ${safeText(task.taskId)} | ${fullTask.successes}/${fullTask.attempted} | ${deltaTask.successes}/${deltaTask.attempted} | ${task.completePairs} | ${percentage(task.pairedSuccessDifference)} | ${decimal(fullTask.meanInputTokens)} / ${decimal(deltaTask.meanInputTokens)} | ${decimal(fullTask.meanLatencyMs)} / ${decimal(deltaTask.meanLatencyMs)} |`,
    );
  }
  lines.push(
    "",
    "Per-task means include all attempted trials. Planned tasks with no attempts remain visible; the JSON includes each task's failures, exact-state checks, usage, costs, and paired outcomes.",
    "",
    "## Evidence checks",
    "",
  );
  lines.push(
    ...(report.reasons.length
      ? report.reasons.map((reason) => `- ${safeText(reason)}`)
      : [
          "- The predeclared completeness and inference checks passed for this controlled suite.",
        ]),
  );
  lines.push(
    "",
    `Non-inferiority margin: ${percentage(report.configuration.nonInferiorityMargin)} absolute success-rate loss. Guardrails: ${report.configuration.minimumPairs} pairs and ${report.configuration.minimumTaskFamilies} task families; these are screening rules, not a power analysis.`,
    "",
    "## Limits",
    "",
    ...report.limitations.map((limit) => `- ${limit}`),
    "",
  );
  return lines.join("\n");
}
