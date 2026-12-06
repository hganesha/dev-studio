import "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { satisfies, maxSatisfying, normalizeConstraint } from "../packages/common/semver.ts";
import { estimateCapacity } from "../packages/execution-runtime/capacity.ts";
import { ComponentRegistry } from "../packages/environment-factory/component-registry.ts";
import { resolveDependencies } from "../packages/environment-factory/dependency-resolver.ts";
import { evaluatePolicy, loadPolicy } from "../packages/policy-engine/policy.ts";
import { EnvironmentFactory } from "../packages/environment-factory/index.ts";
import { declaredRunners } from "../packages/environment-factory/runner-registry.ts";
import { scanRepository } from "../packages/repository-intelligence/scanner.ts";
import { runReadinessProbes } from "../packages/environment-factory/readiness-engine.ts";
import { ROOT } from "../packages/common/fsutil.ts";
import { resolve } from "node:path";

const registry = new ComponentRegistry();
const policy = loadPolicy();
const factory = new EnvironmentFactory(registry, policy, declaredRunners);
const fx = (n: string) => resolve(ROOT, "fixtures", n);

test("semver constraint engine", () => {
  assert.ok(satisfies("22.12.0", ">=20"));
  assert.ok(satisfies("22.12.0", "22"));
  assert.ok(!satisfies("18.20.5", ">=20"));
  assert.ok(satisfies("3.12.8", ">=3.11 <3.13"));
  assert.ok(satisfies("3.12.8", normalizeConstraint(">=3.11,<3.13")));
  assert.ok(satisfies("21.0.5", normalizeConstraint("[17,)")));
  assert.ok(satisfies("9.15.0", "^9.1"));
  assert.ok(!satisfies("10.0.0", "^9.1"));
  assert.equal(maxSatisfying(["18.20.5", "20.18.1", "22.12.0"], [">=20", "<22"]), "20.18.1");
  assert.equal(maxSatisfying(["18.20.5"], [">=20"]), null);
});

test("§21.2 capacity estimator reproduces reference values", () => {
  const r = estimateCapacity({ concurrentAgents: 20, cpuPerAgent: 4, memoryPerAgentGB: 8, vmCpu: 16, vmMemoryGB: 64, reservedPct: 20 });
  assert.deepEqual([r.agentsPerVM, r.vmsRequired, r.availableSlots, r.slotUtilization], [3, 7, 21, 95]);
});

test("§11.2 determinism: identical inputs ⇒ identical lock and logical plan digests", async () => {
  const profile = await scanRepository("cp", fx("customer-platform"));
  const req = { repositoryId: "cp", profile, commit: profile.commitSha, harness: "codex" as const, capabilities: ["git.local", "build.maven", "database.postgresql"], environmentId: "ENV-X" };
  const a = factory.compile(req), b = factory.compile(req);
  assert.equal(a.status, "compiled");
  assert.equal(a.lock!.environmentDigest, b.lock!.environmentDigest);
  assert.equal(a.logicalPlan!.metadata.digest, b.logicalPlan!.metadata.digest);
});

test("§53.1 environment differentiation across packages of one repository", async () => {
  const profile = await scanRepository("cp", fx("customer-platform"));
  const mk = (writable: string[], caps: string[], skills: string[], type: any = "implementation") => factory.compile({ repositoryId: "cp", profile, commit: profile.commitSha, harness: "codex",
    workPackage: { apiVersion: "devstudio/v1", kind: "WorkPackage", metadata: { id: "WP", initiativeId: "I", revision: 1 }, spec: { title: "t", type, repositories: [], objective: "", dependencies: [], scope: { writable, protected: [] }, skills, capabilities: caps, acceptance: [], execution: { preferredHarness: "codex", fallbackHarnesses: [], maxAttempts: 1, timeoutMinutes: 60 }, delivery: { strategy: "integration-queue", approvalRequired: true } } } as any });
  const ids = (c: any) => c.graph.nodes.map((n: any) => n.componentId);
  const backend = mk(["services/customer-api/**"], ["git.local", "build.maven", "testing.junit", "database.postgresql"], ["java.service.implementation"]);
  const frontend = mk(["apps/web/**"], ["git.local", "package.pnpm"], ["frontend.react.implementation"]);
  const e2e = mk(["e2e/**"], ["git.local", "build.maven", "database.postgresql"], ["testing.browser"], "e2e");
  assert.ok(ids(backend).includes("runtime.java") && ids(backend).includes("build.maven") && !ids(backend).includes("testing.playwright"));
  assert.ok(!ids(frontend).includes("runtime.java") && !ids(frontend).includes("build.maven") && ids(frontend).includes("package.pnpm"));
  assert.ok(ids(e2e).includes("testing.playwright") && ids(e2e).includes("browser.chromium") && ids(e2e).includes("runtime.java"));
  assert.equal(backend.graph.nodes.find((n: any) => n.componentId === "database.postgresql")!.resolvedVersion.split(".")[0], "16", "compose refinement pins PostgreSQL 16");
  assert.equal(backend.graph.nodes.find((n: any) => n.componentId === "runtime.java")!.resolvedVersion.split(".")[0], "21");
  assert.equal(e2e.logicalPlan!.resources.cpu, 8);
  assert.notEqual(backend.lock!.environmentDigest, frontend.lock!.environmentDigest);
});

test("conflicting declarations are reported with provenance, never silently resolved", async () => {
  const profile = await scanRepository("cd", fx("conflicting-deps"));
  assert.equal(profile.conflicts.length, 1);
  assert.deepEqual(profile.conflicts[0].facts.map((f) => f.path).sort(), [".nvmrc", "package.json"]);
  const c = factory.compile({ repositoryId: "cd", profile, commit: profile.commitSha, harness: "fixture" });
  assert.equal(c.status, "blocked");
  const v = c.graph.conflicts.find((x) => x.kind === "version")!;
  assert.ok(v.constraints.some((k) => k.source?.path === ".nvmrc"));
  assert.ok(v.resolutionOptions.length > 0);
});

test("inferred dependencies require approval before installation (§9.2)", async () => {
  const profile = await scanRepository("py", fx("python-app"));
  const fact = profile.facts.find((f) => f.capability === "database.postgresql")!;
  assert.equal(fact.classification, "inferred");
  const withSkill = factory.compile({ repositoryId: "py", profile, commit: profile.commitSha, harness: "fixture", skills: ["python.service.implementation"], extra: [{ capability: "database.postgresql", classification: "inferred", source: { kind: "repository", ref: "py", path: fact.source.path } }] });
  assert.ok(withSkill.graph.pendingApprovals.some((p) => p.capability === "database.postgresql"));
  assert.ok(!withSkill.graph.nodes.some((n) => n.componentId === "database.postgresql"));
  const approved = factory.compile({ repositoryId: "py", profile, commit: profile.commitSha, harness: "fixture", approvals: ["database.postgresql"], extra: [{ capability: "database.postgresql", classification: "inferred", source: { kind: "repository", ref: "py" } }] });
  assert.ok(approved.graph.nodes.some((n) => n.componentId === "database.postgresql"));
  assert.equal(withSkill.graph.nodes.find((n) => n.componentId === "runtime.python")!.resolvedVersion.split(".").slice(0, 2).join("."), "3.12");
});

test("privileged components are denied by policy (§32.2)", () => {
  const g = resolveDependencies([{ capability: "container.runtime", classification: "approved", source: { kind: "capability", ref: "t" } }], registry);
  const d = evaluatePolicy(g, policy, registry);
  assert.equal(d.allowed, false);
  assert.ok(d.decisions.some((x) => x.rule === "security.privileged" && x.effect === "deny"));
});

test("platform-conditional resolution binds Swift to Mac runners and .NET Framework to Windows", async () => {
  const swift = await scanRepository("sw", fx("swift-app"));
  const s = factory.compile({ repositoryId: "sw", profile: swift, commit: swift.commitSha, harness: "fixture", network: "approved-registry" });
  assert.equal(s.graph.platform.os, "darwin");
  assert.match(s.physicalPlan!.runnerId, /^mac-runners/);
  const net = await scanRepository("ld", fx("legacy-dotnet"));
  const n = factory.compile({ repositoryId: "ld", profile: net, commit: net.commitSha, harness: "fixture", network: "approved-registry" });
  assert.equal(n.graph.platform.os, "windows");
  assert.match(n.physicalPlan!.runnerId, /^windows-runners/);
});

test("optimizer never trades mandatory constraints: dedicated isolation only binds dedicated VMs", async () => {
  const profile = await scanRepository("ns", fx("node-service"));
  const c = factory.compile({ repositoryId: "ns", profile, commit: profile.commitSha, harness: "fixture", isolation: "dedicated" });
  assert.equal(c.physicalPlan!.runtime, "dedicated-vm");
  assert.ok(c.physicalPlan!.candidates.filter((x) => x.runtime === "vmss-docker").every((x) => !x.eligible));
});

test("generated Dockerfile never embeds source, prompts or credentials", async () => {
  const profile = await scanRepository("cp", fx("customer-platform"));
  const c = factory.compile({ repositoryId: "cp", profile, commit: profile.commitSha, harness: "claude", capabilities: ["package.pnpm"] });
  const df = c.physicalPlan!.artifacts.find((a) => a.kind === "dockerfile")!.content;
  assert.match(df, /^FROM ubuntu:24.04/m);
  assert.match(df, /USER agent/);
  assert.doesNotMatch(df, /COPY|ADD |API_KEY|TOKEN|SECRET/);
  assert.match(df, /@anthropic-ai\/claude-code@/);
});

test("registry governance: agents may propose but never certify (§10.3)", () => {
  registry.propose({ id: "media.sox", category: "library", provides: ["audio.sox"], versions: ["14.4.2"], platforms: ["linux-amd64"] }, { type: "agent", identity: "EXEC-1" });
  assert.equal(registry.get("media.sox")!.metadata.lifecycle, "proposed");
  registry.transition("media.sox", "validated", { type: "agent", identity: "EXEC-1" });
  assert.throws(() => registry.transition("media.sox", "certified", { type: "agent", identity: "EXEC-1" }), /may not certify/);
  assert.throws(() => registry.transition("media.sox", "certified", { type: "agent", identity: "EXEC-1" }), (e: Error) => !e.message.includes("§"));
  assert.throws(() => registry.transition("media.sox", "active", { type: "human", identity: "lead" }), /invalid lifecycle/);
  registry.transition("media.sox", "certified", { type: "human", identity: "lead" });
  assert.equal(registry.get("media.sox")!.metadata.lifecycle, "certified");
});

test("the model access profile binds the harness allowlist only to a Docker runner", () => {
  const docker = declaredRunners().find(r => r.platform.os === "linux" && r.runtimes.includes("docker")) ??
    { ...declaredRunners()[0], runnerId: "docker-proof", platform: { os: "linux" as const, architecture: "amd64" as const }, runtimes: ["docker" as const] };
  const native = { ...docker, runnerId: "native-proof", runtimes: ["native" as const] };
  const available = new EnvironmentFactory(registry, policy, () => [native, docker].map(r => ({
    ...r, declaredOnly: false, networkProfiles: ["restricted", "approved-model-endpoints"], securityProfiles: ["standard"],
  })));
  const request = { repositoryId: "fixture", commit: "HEAD", harness: "codex" as const, platform: docker.platform, requireLive: true };
  const result = available.compile({ ...request, network: "approved-model-endpoints" });
  assert.equal(result.status, "compiled");
  assert.equal(result.physicalPlan?.runtime, "docker");
  assert.deepEqual(result.physicalPlan?.modelHosts, ["api.openai.com"]);
  assert.equal(available.compile({ ...request, network: "restricted" }).physicalPlan?.modelHosts, undefined);
  assert.equal(available.compile({ ...request, network: "approved-model-endpoints", runnerId: native.runnerId }).status, "blocked");
});

test("the Studio client reports its absent bridge without blocking legacy no-tool declarations", async () => {
  for (const capability of ["studio.capabilities", "contract.validation", "mcp.client", "capability.studio-client"]) {
    const graph = resolveDependencies([{ capability, classification: "declared", source: { kind: "capability", ref: "test" } }], registry);
    const client = registry.get("capability.studio-client")!;
    assert.equal(client.spec.bindings.native, undefined);
    assert.equal(client.spec.bindings.docker, undefined);
    for (const runtime of ["native", "remote"] as const) {
      const results = await runReadinessProbes({
        graph: { ...graph, nodes: graph.nodes.filter(n => n.componentId === client.metadata.id) }, registry,
        runtime: { runtimeId: "probe", runtime, executionRuntime: "native", workspacePath: ROOT, env: {},
          runCommand: async () => { throw new Error("a Node binary probe cannot establish bridge availability"); } },
      });
      assert.deepEqual(results[0], { probe: "capability.studio-client:capability.gateway", ok: false, unsupported: true,
        blocking: capability === "mcp.client" || capability === "capability.studio-client",
        detail: "not available: no bridge installed", durationMs: 0 });
    }
  }
});

test("Swift and .NET Framework never fall back to a Linux or WSL runner, even with an explicit target", async () => {
  const linux = declaredRunners().find(r => r.platform.os === "linux")!;
  for (const name of ["swift-app", "legacy-dotnet"]) {
    const profile = await scanRepository(name, fx(name));
    const result = factory.compile({ repositoryId: name, profile, commit: profile.commitSha, harness: "fixture", runnerId: linux.runnerId });
    assert.equal(result.status, "blocked");
    assert.ok(result.graph.conflicts.some(c => c.kind === "platform"), name);
  }
});

test("a leased iOS simulator consumes capacity even when the Mac still has spare CPU", async () => {
  const mac = declaredRunners().find(r => r.platform.os === "darwin")!;
  mac.declaredOnly = false;
  mac.capacity.iosSimulators = 1;
  mac.reserved = { cpu: 1, memoryGB: 1, iosSimulators: 1 };
  const profile = await scanRepository("ios", fx("swift-app"));
  const result = new EnvironmentFactory(registry, policy, () => [mac]).compile({ repositoryId: "ios", profile, requireLive: true, commit: profile.commitSha, harness: "fixture", network: "approved-registry" });
  assert.equal(result.status, "blocked");
  assert.match(JSON.stringify(result.physicalPlan?.candidates), /no idle iOS simulator capacity/);
});
