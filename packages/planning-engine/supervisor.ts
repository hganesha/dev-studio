import { readFileSync } from "node:fs";
import YAML from "yaml";
import { resolve } from "node:path";
import type { Initiative, RepositoryProfile, Repository, RepositorySnapshot, WorkPackage, ExecutionPlan, HarnessId, HarnessCapabilities, Workflow } from "../contracts/index.ts";
import { API_VERSION } from "../contracts/index.ts";
import { newId, nowIso, digestOf } from "../common/canonical.ts";
import { ROOT } from "../common/fsutil.ts";
import type { ComponentRegistry } from "../environment-factory/component-registry.ts";
import { detectScopeConflicts, layerPlan } from "../dependency-scheduler/scheduler.ts";
import { canonicalCriterion } from "../verification-engine/verify.ts";
import { DEFAULT_COMPLEXITY } from "./model-tiers.ts";
import { lockEntry } from "../skills/lock.ts";

/**
 * Pi supervisory intelligence boundary (§3.1): reasoning, planning and adaptation — never durable state.
 * `PiSupervisor` is the contract; `HeuristicSupervisor` is the deterministic implementation used when the
 * Pi SDK is not configured. Repositories may ship a conformance playbook (devstudio.fixture.json).
 */
export interface PiSupervisor {
  readonly name: string;
  plan(i: { initiative: Initiative; repos: { repo: Repository; profile: RepositoryProfile; snapshot: RepositorySnapshot }[]; availability: Record<HarnessId, HarnessCapabilities> }): Promise<Omit<ExecutionPlan, "id" | "revision" | "approved" | "createdAt" | "conflicts">>;
  selectAgent(wp: WorkPackage, availability: Record<HarnessId, HarnessCapabilities>): { harness: HarnessId; fallbacks: HarnessId[]; rationale: string };
  classifyFailure(f: { error?: string; verificationFailed: boolean; scopeViolation: boolean; exitCode?: number | null }): { kind: "transient" | "harness" | "environment" | "implementation" | "scope"; retry: boolean; switchHarness: boolean; rationale: string };
}

const AGENTS = YAML.parse(readFileSync(resolve(ROOT, "registries/agents/agents.yaml"), "utf8")) as { role: string; harness: HarnessId; skills: string[]; capabilities: string[] }[];
const REAL: HarnessId[] = ["codex", "claude", "opencode", "pi"];

function wp(id: string, initiativeId: string, baseline: string, repoId: string, s: Partial<WorkPackage["spec"]> & { title: string; role?: string }): WorkPackage {
  const agent = AGENTS.find((a) => a.role === s.role) ?? AGENTS[0];
  return {
    apiVersion: API_VERSION, kind: "WorkPackage", metadata: { id, initiativeId, revision: 1 },
    spec: {
      title: s.title, type: s.type ?? "implementation", repositories: [{ id: repoId, baseline }], objective: s.objective ?? s.title,
      dependencies: s.dependencies ?? [], scope: s.scope ?? { writable: ["**"], protected: [] },
      skills: s.skills ?? agent.skills, capabilities: s.capabilities ?? agent.capabilities,
      acceptance: s.acceptance ?? ["tests_pass", "no_scope_violations", "no_secrets_added"],
      complexity: s.complexity ?? { ...DEFAULT_COMPLEXITY },
      execution: { preferredHarness: agent.harness, fallbackHarnesses: [], maxAttempts: 3, timeoutMinutes: 60, ...(s.execution ?? {}) } as WorkPackage["spec"]["execution"],
      delivery: s.delivery ?? { strategy: "integration-queue", approvalRequired: true },
      verifyCommand: s.verifyCommand,
    },
  };
}

function workflowFor(initiative: Initiative, profile: RepositoryProfile): Workflow {
  if (initiative.workflow) return initiative.workflow;
  const text = initiative.title + " " + initiative.objective;
  const patterns: [Workflow, RegExp][] = [
    ["audit", /\baudit\b/i], ["review", /\breview\b/i], ["migration", /\bmigrat(e|ion)\b/i],
    ["conversion", /\b(convert|conversion|port)\b/i], ["performance", /\b(performance|optimi[sz]e|latency|throughput)\b/i],
    ["modernization", /\b(moderni[sz]e|moderni[sz]ation|upgrade)\b/i], ["fix", /\b(fix|bug|repair|regression)\b/i],
  ];
  return patterns.find(([, pattern]) => pattern.test(text))?.[0] ?? (profile.strategy.scenarios.includes("empty") || !profile.modules.length && !profile.languages.length ? "bootstrap" : "feature");
}

function testCommand(profile: RepositoryProfile) {
  const module = profile.modules.find(m => m.path === ".") ?? profile.modules[0];
  if (!module) return undefined;
  const commands: Record<string, string> = { npm: "npm test", maven: "mvn -q test", python: "python3 -m pytest", go: "go test ./...", cargo: "cargo test", swiftpm: "swift test", dotnet: "dotnet test", gradle: "./gradlew test" };
  const cmd = commands[module.kind];
  if (!cmd || module.path === ".") return cmd;
  return "cd '" + module.path.replaceAll("'", "'\\''") + "' && " + cmd;
}

export class HeuristicSupervisor implements PiSupervisor {
  constructor(private registry: ComponentRegistry) {}
  readonly name = "heuristic-supervisor (Pi SDK not configured)";

  selectAgent(w: WorkPackage, av: Record<HarnessId, HarnessCapabilities>) {
    const ok = (h: HarnessId) => {
      const caps = av[h] as (HarnessCapabilities & { auth?: { ok: boolean } }) | undefined;
      return !!caps?.available && caps.auth?.ok !== false;
    };
    const preferred = w.spec.execution.preferredHarness;
    const candidates = [preferred, ...w.spec.execution.fallbackHarnesses, ...REAL].filter((h, i, a) => a.indexOf(h) === i);
    const live = candidates.filter(h => h !== "fixture" && ok(h));
    if (live.length) return { harness: live[0], fallbacks: live.slice(1), rationale: live[0] === preferred ? `preferred harness ${preferred} available` : `${preferred} unavailable; selected ${live[0]}` };
    return { harness: preferred, fallbacks: [], rationale: `install and authenticate ${preferred} before dispatch` };
  }

  classifyFailure(f: { error?: string; verificationFailed: boolean; scopeViolation: boolean; exitCode?: number | null }) {
    if (f.scopeViolation) return { kind: "scope" as const, retry: true, switchHarness: false, rationale: "changes escaped writable scope — retry with reinforced scope instructions" };
    if (f.error && /rate limit|429|ECONNRESET|timeout|unavailable/i.test(f.error)) return { kind: "transient" as const, retry: true, switchHarness: false, rationale: "transient provider/network failure" };
    if (f.error && /environment|probe|readiness|no eligible runner/i.test(f.error)) return { kind: "environment" as const, retry: false, switchHarness: false, rationale: "environment cannot be satisfied — requires plan or policy change" };
    if (f.exitCode !== 0 && f.exitCode !== undefined && !f.verificationFailed) return { kind: "harness" as const, retry: true, switchHarness: true, rationale: `harness process exited ${f.exitCode} — continue on fallback harness from portable checkpoint` };
    return { kind: "implementation" as const, retry: true, switchHarness: true, rationale: "acceptance criteria not met — retry on fallback harness from checkpoint" };
  }

  async plan({ initiative, repos, availability }: Parameters<PiSupervisor["plan"]>[0]) {
    const packages: WorkPackage[] = [];
    const design: ExecutionPlan["solutionDesign"] = { summary: initiative.objective, components: [], decisions: [], contracts: [] };
    const planner = this.name;
    const { byRepository, migrationOrder, ...sharedChecks } = initiative.checks ?? {};
    const migrating = repos.some(({ profile }) => workflowFor(initiative, profile) === "migration");
    if (migrating && repos.length > 1 && (!migrationOrder || migrationOrder.length !== repos.length ||
        migrationOrder.some(id => !repos.some(({ repo }) => repo.id === id)))) {
      throw new Error("multi-repository migrations require checks.migrationOrder containing every repository ID in producer-to-consumer order");
    }
    const ordered = migrating && migrationOrder ? migrationOrder.map(id => repos.find(({ repo }) => repo.id === id)!) : repos;
    for (const { repo, profile, snapshot } of ordered) {
      const workflow = workflowFor(initiative, profile);
      if (workflow === "demo") {
        if (repos.length !== 1 || repo.readOnly || repo.name !== "node-service") throw new Error("demo requires the node-service conformance repository");
        const playbook = JSON.parse(readFileSync(resolve(ROOT, "fixtures/node-service/devstudio.fixture.json"), "utf8"));
        Object.assign(design, playbook.solutionDesign);
        for (const spec of playbook.packages) {
          const w = wp(spec.id, initiative.id, snapshot.commitSha, repo.id, spec);
          w.spec.workflow = "demo";
          w.spec.repositories[0].snapshotId = snapshot.id;
          w.spec.execution.preferredHarness = "fixture";
          w.spec.execution.fallbackHarnesses = ["fixture"];
          packages.push(w);
        }
        continue;
      }
      const skill = this.registry.skill("workflow." + workflow);
      if (!skill?.verifier || !skill.output || skill.workflow !== workflow) throw new Error(`no implemented verifier for workflow: ${workflow}`);
      const report = skill.output === "report";
      // wave1-B4: domain skills a workflow composes (review.code for review), locked after the workflow skill
      const domainSkills = this.registry.listSkills().filter(s => !s.workflow && s.workflows?.includes(workflow));
      if (repo.readOnly && !report) throw new Error(`${repo.name} is read-only; choose review or audit`);
      const checks = { ...sharedChecks, ...byRepository?.[repo.id] };
      if (report && checks.preview) throw new Error(`${repo.name}: a UI preview requires a change-producing workflow`);
      for (const input of skill.inputs ?? []) {
        if (checks[input] === undefined) throw new Error(`${repo.name}: ${workflow} requires checks.${input} before planning`);
      }
      const verifyCommand = report ? undefined : checks.test ?? testCommand(profile) ?? (workflow === "fix" ? checks.probe : undefined);
      if (!report && !verifyCommand && canonicalCriterion(skill.verifier) === "tests_pass") {
        throw new Error(`${repo.name}: provide checks.test for clean-checkout acceptance`);
      }
      for (const service of checks.services ?? []) {
        const components = this.registry.providersOf(service);
        if (!components.some(component => component.metadata.category === "service")) throw new Error(`unknown service capability: ${service}`);
      }
      const upstream = migrating && packages.at(-1);
      const role = report ? "analyst" : profile.languages.includes("Java") ? "backend-engineer" : "frontend-engineer";
      const w = wp("WP-" + String(packages.length + 1).padStart(2, "0"), initiative.id, snapshot.commitSha, repo.id, {
        title: `${workflow} · ${repo.name}`, objective: initiative.objective, role,
        type: report ? "analysis" : workflow === "fix" ? "repair" : workflow === "bootstrap" ? "bootstrap" : "implementation",
        skills: [skill.id, ...domainSkills.map(s => s.id)], capabilities: ["git.local", ...checks.services ?? []],
        dependencies: upstream ? [{ package: upstream.metadata.id, kind: "artifact", condition: "integrated" }] : [],
        scope: { writable: report ? [] : ["**"], protected: report ? ["**"] : [] },
        acceptance: [...new Set(["no_scope_violations", ...(verifyCommand ? ["tests_pass"] : []), ...(verifyCommand && ["feature", "fix", "bootstrap"].includes(workflow) ? ["tests_added"] : []), ...(report ? [] : ["no_secrets_added"]), skill.verifier])],
        verifyCommand,
      });
      w.spec.workflow = workflow; w.spec.output = skill.output;
      w.spec.checks = checks;
      w.spec.skillLock = [lockEntry(skill), ...domainSkills.map(s => lockEntry(s))]; // wave1-B3: unchanged for skills without a bundle
      w.spec.repositories[0].snapshotId = snapshot.id;
      const selection = this.selectAgent(w, availability);
      w.spec.execution.preferredHarness = selection.harness;
      w.spec.execution.fallbackHarnesses = selection.fallbacks;
      packages.push(w);
      design.components.push(repo.name);
      design.decisions.push(`${repo.name}: ${skill.id}@${skill.version}; ${selection.rationale}`);
    }
    if (migrationOrder && migrating) design.decisions.push(`Migration sequence: ${design.components.join(" → ")}`);
    layerPlan(packages); // throws on cycles
    return { initiativeId: initiative.id, solutionDesign: design, packages, planner };
  }
}

export function finalizePlan(base: Awaited<ReturnType<PiSupervisor["plan"]>>, revision = 1): ExecutionPlan {
  return { ...base, packages: base.packages.map(w => ({ ...w, metadata: { ...w.metadata, revision } })), id: newId("PLAN"), revision, approved: false, createdAt: nowIso(), conflicts: detectScopeConflicts(base.packages) };
}

export function approvedPlanDigest(plan: ExecutionPlan) {
  return digestOf({ id: plan.id, revision: plan.revision, initiativeId: plan.initiativeId, packages: plan.packages, design: plan.solutionDesign, conflicts: plan.conflicts, ...(plan.executionTarget && { executionTarget: plan.executionTarget }),
    ...(plan.executionProfile && { executionProfile: plan.executionProfile }) }); // wave2-B2: only plans that pin a profile carry it
}
