import type { RehearsalInventory, WorkPackage } from "../contracts/index.ts";
import type { ExecResult } from "../common/fsutil.ts";
import { canonicalize } from "../common/canonical.ts";
import type { VerifyContext } from "./workflows.ts";
import { validateChecks, verifyRegression, REGRESSION_VERIFIER } from "./workflows.ts";
import { compareRehearsalInventory, validateRehearsalInventory } from "./rehearsal-inventory.ts";

const PARITY = "parity@1";
const BENCHMARK = "benchmark@1";
const REHEARSAL = "rehearsal@1";

/** Probe stdout is JSON. Stderr and exit codes are retained separately as raw evidence. */
function jsonOutput(result: ExecResult): unknown {
  if (result.code !== 0) throw new Error(`command exited ${result.code}`);
  try { return JSON.parse(result.stdout); }
  catch { throw new Error("probe stdout must contain one JSON value"); }
}

function matches(base: unknown, candidate: unknown, tolerance: number): boolean {
  if (typeof base === "number" && typeof candidate === "number") {
    return Number.isFinite(base) && Number.isFinite(candidate) && Math.abs(base - candidate) <= tolerance;
  }
  if (Array.isArray(base) || Array.isArray(candidate)) {
    return Array.isArray(base) && Array.isArray(candidate) && base.length === candidate.length &&
      base.every((value, index) => matches(value, candidate[index], tolerance));
  }
  if (base && candidate && typeof base === "object" && typeof candidate === "object") {
    const left = base as Record<string, unknown>, right = candidate as Record<string, unknown>;
    return Object.keys(left).length === Object.keys(right).length &&
      Object.keys(left).every(key => Object.hasOwn(right, key) && matches(left[key], right[key], tolerance));
  }
  return base === candidate;
}

function pinnedInputs(ctx: VerifyContext, paths: string[] = []) {
  return paths.length ? { commit: ctx.baseline, paths } : undefined;
}

function decision(ctx: VerifyContext, verifier: string, detail: string, passed: boolean, raw: unknown) {
  const evidence = ctx.artifacts.putJson({ verifier, baseline: ctx.baseline, candidate: ctx.candidate, decision: { passed, detail }, raw });
  return { passed, detail, evidence };
}

async function verifyParity(wp: WorkPackage, ctx: VerifyContext) {
  const { probe, targetProbe = probe, compatibility = [], tolerance = 0, inputFiles } = wp.spec.checks ?? {};
  const candidate = ctx.candidate;
  if (!probe || !targetProbe || !candidate) return { passed: false, detail: "approved comparison commands and candidate required" };
  const baseline = await ctx.run(ctx.baseline, probe);
  const result = await ctx.run(candidate, targetProbe, pinnedInputs(ctx, inputFiles));
  const matrix = [];
  for (const entry of compatibility) {
    const before = await ctx.run(ctx.baseline, entry.command);
    const after = await ctx.run(candidate, entry.command, pinnedInputs(ctx, inputFiles));
    matrix.push({ ...entry, before, after });
  }
  const raw = { probe, targetProbe, tolerance, inputFiles, baseline, result, matrix };
  try {
    const before = jsonOutput(baseline);
    const after = jsonOutput(result);
    if (before === null || after === null || Array.isArray(before) && !before.length ||
        typeof before === "object" && !Object.keys(before).length) throw new Error("comparison corpus produced no observations");
    if (!matches(before, after, tolerance)) throw new Error("observable outputs differ beyond approved tolerance");
    if (matrix.some(run => run.before.code || run.after.code)) throw new Error("compatibility matrix failed");
    return decision(ctx, PARITY, `observable outputs matched and ${matrix.length} compatibility command(s) passed on both trees`, true, raw);
  } catch (error) {
    return decision(ctx, PARITY, String((error as Error).message), false, raw);
  }
}

function measurement(result: ExecResult, expectedUnit: string) {
  const value = jsonOutput(result) as { value?: number; unit?: string } | null;
  if (!value || value.unit !== expectedUnit || typeof value.value !== "number" || !Number.isFinite(value.value) || value.value <= 0) {
    throw new Error(`benchmark must produce a finite positive value in ${expectedUnit}`);
  }
  return value.value;
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

async function verifyBenchmark(wp: WorkPackage, ctx: VerifyContext) {
  const { probe, test, direction, minimumImprovementPct, metricUnit, samples = 5, inputFiles } = wp.spec.checks ?? {};
  const candidate = ctx.candidate;
  if (!probe || !test || !direction || !minimumImprovementPct || !metricUnit || !candidate) {
    return { passed: false, detail: "approved workload, correctness check, unit, direction and improvement threshold required" };
  }
  const overlay = pinnedInputs(ctx, inputFiles);
  const beforeTest = await ctx.run(ctx.baseline, test);
  const afterTest = await ctx.run(candidate, test, overlay);
  const baseline: ExecResult[] = [], result: ExecResult[] = [];
  const raw = { probe, test, direction, minimumImprovementPct, metricUnit, inputFiles, beforeTest, afterTest, baseline, result };
  if (beforeTest.code || afterTest.code) return decision(ctx, BENCHMARK, "correctness must pass on both trees", false, raw);
  for (let i = 0; i < samples; i++) {
    if (i % 2) {
      result.push(await ctx.run(candidate, probe, overlay));
      baseline.push(await ctx.run(ctx.baseline, probe));
    } else {
      baseline.push(await ctx.run(ctx.baseline, probe));
      result.push(await ctx.run(candidate, probe, overlay));
    }
  }
  try {
    const baselineMedian = median(baseline.map(run => measurement(run, metricUnit)));
    const candidateMedian = median(result.map(run => measurement(run, metricUnit)));
    const improvementPct = (direction === "lower" ? 1 : -1) * (baselineMedian - candidateMedian) / baselineMedian * 100;
    const passed = Number.isFinite(improvementPct) && improvementPct >= minimumImprovementPct;
    return decision(ctx, BENCHMARK, `median ${baselineMedian} → ${candidateMedian} ${metricUnit}; ${improvementPct.toFixed(2)}% improvement, ${minimumImprovementPct}% required`,
      passed, { ...raw, baselineMedian, candidateMedian, improvementPct });
  } catch (error) {
    return decision(ctx, BENCHMARK, String((error as Error).message), false, raw);
  }
}

const shellQuote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";

interface Phase { name: string; command: string }

/** Each phase runs in the same disposable workspace and service network established by the tree verifier. */
function rehearsalScript(phases: Phase[]) {
  return [
    'trace=$(mktemp -d) || exit 1',
    'trap \'rm -rf "$trace"\' EXIT',
    ...phases.flatMap(({ name, command }) => [
      `sh -c ${shellQuote(command)} > "$trace/out" 2> "$trace/err"`,
      'status=$?',
      `printf '%s\\t%s\\t' ${shellQuote(name)} "$status"`,
      'base64 < "$trace/out" | tr -d "\\r\\n"',
      "printf '\\t'",
      'base64 < "$trace/err" | tr -d "\\r\\n"',
      "printf '\\n'",
      '[ "$status" -eq 0 ] || exit "$status"',
    ]),
  ].join("\n");
}

async function verifyRehearsal(wp: WorkPackage, ctx: VerifyContext) {
  const { prepare, sourceProbe, probe, targetProbe, recover, inputFiles, expectedInventory } = wp.spec.checks ?? {};
  if (!prepare || !sourceProbe || !probe || !targetProbe || !recover || !ctx.candidate) {
    return { passed: false, detail: "approved seed, source probe, migration, target probe and recovery commands required" };
  }
  let inventory: RehearsalInventory | undefined;
  if (expectedInventory !== undefined) {
    try {
      validateChecks({ expectedInventory });
      const artifact = ctx.artifacts.getJson(expectedInventory);
      if (artifact === null) throw new Error("expected inventory artifact is missing");
      inventory = validateRehearsalInventory(artifact);
    } catch (error) {
      return decision(ctx, REHEARSAL, (error as Error).message, false, { expectedInventory });
    }
  }
  const phases = [
    { name: "seed", command: prepare }, { name: "source", command: sourceProbe },
    { name: "forward", command: probe }, { name: "target", command: targetProbe },
    { name: "recover", command: recover }, { name: "recovered", command: sourceProbe },
  ];
  const run = await ctx.run(ctx.candidate, rehearsalScript(phases), pinnedInputs(ctx, inputFiles));
  const frames = run.stdout.trimEnd().split("\n").map(line => {
    const [name, status, stdout, stderr] = line.split("\t");
    return { name, code: Number(status), stdout: Buffer.from(stdout ?? "", "base64").toString(), stderr: Buffer.from(stderr ?? "", "base64").toString() };
  });
  const raw = { phases, frames, inputFiles, expectedInventory, exitCode: run.code, stderr: run.stderr };
  try {
    if (run.code || frames.length !== phases.length || frames.some((frame, i) => frame.code !== 0 || frame.name !== phases[i].name)) {
      throw new Error("one or more rehearsal phases failed");
    }
    const source = jsonOutput(frames[1]);
    const target = jsonOutput(frames[3]);
    const recovered = jsonOutput(frames[5]);
    if (inventory) {
      const comparisons = compareRehearsalInventory(inventory, [
        { phase: "source", records: source }, { phase: "target", records: target }, { phase: "recovered", records: recovered },
      ]);
      const failures = comparisons.flatMap(({ phase, missing, unexpected, changed }) =>
        ([["missing", missing], ["unexpected", unexpected], ["changed", changed]] as const)
          .filter(([, ids]) => ids.length)
          .map(([kind, ids]) => `${phase} ${kind} ${ids.slice(0, 5).map(id => JSON.stringify(id)).join(", ")}${ids.length > 5 ? ` and ${ids.length - 5} more` : ""}`));
      return decision(ctx, REHEARSAL, failures.length ? failures.join(". ") :
        `${inventory.records.length} expected records matched the source, target and recovered inventories`, !failures.length,
      { ...raw, inventory: { name: inventory.name, records: inventory.records.length, comparisons } });
    }
    if (!Array.isArray(source) || !source.length || !source.every(row => row && typeof row === "object" && !Array.isArray(row) && Object.keys(row).length)) {
      throw new Error("source probe must report a nonempty JSON array of normalized records");
    }
    const normalized = canonicalize(source);
    if (normalized !== canonicalize(target)) throw new Error("target records or invariants differ from the source");
    if (normalized !== canonicalize(recovered)) throw new Error("recovery failed to restore the source records and invariants");
    return decision(ctx, REHEARSAL, `${source.length} normalized records reconciled and recovered`, true, raw);
  } catch (error) {
    return decision(ctx, REHEARSAL, String((error as Error).message), false, raw);
  }
}

type ChangeVerifier = typeof verifyRegression;
export const changeVerifiers: ReadonlyMap<string, ChangeVerifier> = new Map([
  [REGRESSION_VERIFIER, verifyRegression], [PARITY, verifyParity], [BENCHMARK, verifyBenchmark], [REHEARSAL, verifyRehearsal],
]);
