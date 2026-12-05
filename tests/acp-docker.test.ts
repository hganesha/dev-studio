import { DATA } from "./helpers.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fixtureAcpAdapter } from "../adapters/harness-acp/adapter.ts";
import { DockerRuntimeAdapter } from "../adapters/runtime-docker/index.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { checkedGit, run } from "../packages/common/fsutil.ts";
import type { AgentEvent, ExecutionRequest, PhysicalRuntimePlan, RuntimeHandle } from "../packages/contracts/index.ts";
import { BRIEF_SAMPLES } from "../packages/prompts/samples.ts";
import { digestOf } from "../packages/common/canonical.ts";
import { probeHarnessIntegrations } from "../packages/runner-transport/integration-probes.ts";
import { createHarnessRegistry } from "../adapters/harness-common/registry.ts";

test("fixture ACP probes, prompts, edits and collects inside the isolated Docker runtime", {
  skip: process.env.DEVSTUDIO_TEST_ACP_DOCKER !== "1", timeout: 180_000,
}, async t => {
  const adapter = new DockerRuntimeAdapter(new ArtifactStore(DATA));
  const workspace = join(DATA, "workspace");
  mkdirSync(workspace);
  await checkedGit(workspace, "init", "-q");
  writeFileSync(join(workspace, ".gitignore"), ".devstudio/\n");
  await checkedGit(workspace, "add", ".gitignore");
  await checkedGit(workspace, "-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "base");
  const imageKey = "sha256:" + randomUUID().replaceAll("-", "");
  const plan: PhysicalRuntimePlan = {
    id: "acp", runtime: "docker", runnerId: "local-docker", poolId: "local", imageKey, dependencyCacheKey: "-", environmentDigest: "acp",
    cacheStatus: "miss", reuseStrategy: "component-composition", candidates: [], estimatedProvisioningSeconds: 1,
    resources: { cpu: 1, memoryGB: 1, diskGB: 1, profile: "standard-implementation" },
    artifacts: [{ kind: "dockerfile", name: "Dockerfile", content: "FROM node:22-alpine\n" }],
  };
  let runtime: RuntimeHandle | undefined;
  t.after(async () => {
    try { if (runtime) await adapter.release(runtime); }
    finally { await run("docker", ["image", "rm", "devstudio/env:" + imageKey.slice(7, 19)]); }
  });
  runtime = await adapter.provision(plan, workspace);
  await adapter.enforce(runtime, { network: "restricted", allowPaths: [workspace], denyPaths: [], privileged: false, cpu: 1, memoryGB: 1 });
  const ctx = structuredClone(BRIEF_SAMPLES.feature);
  ctx.workPackage.spec.execution.fixture = { edits: [{ path: "greeting", content: "hello\n" }] };
  await adapter.hydrate(runtime, { contextBundle: ctx, instructionFiles: {} });
  const probes = await probeHarnessIntegrations(createHarnessRegistry(), "fixture", runtime);
  assert.equal(probes["fixture.acp"]?.ok, true, probes["fixture.acp"]?.detail);
  const harness = fixtureAcpAdapter();
  const launch = await harness.prepare(ctx, runtime);
  const execution: ExecutionRequest = {
    executionId: "acp", initiativeId: "test", workPackageRef: { id: ctx.workPackage.metadata.id, revision: 1 },
    agent: { role: "test", harness: "fixture", skills: [] }, source: { repositoryId: "test", baselineCommit: "HEAD", snapshotRef: "-" },
    environment: { logicalPlanRef: "-", environmentLockRef: "-", physicalPlanRef: plan.id }, contextBundleRef: "-", policyRef: "-",
    budget: { timeoutMinutes: 1, maxAttempts: 1 },
    launchDescriptor: { v: 1, harness: "fixture", integrationId: "fixture.acp", requirement: "required", contextDigest: digestOf(ctx) },
  };
  const session = await harness.start({ runtime, context: ctx, launch, execution }, adapter);
  const events: AgentEvent[] = [];
  for await (const event of harness.events(session)) events.push(event);
  assert.equal((await harness.inspect(session)).state, "completed", JSON.stringify(events));
  assert.ok(events.some(e => e.type === "session.started" && (e.data as { integration: string }).integration === "fixture.acp"));
  assert.deepEqual((await harness.collect(session, runtime)).changedFiles, ["greeting"]);
  assert.equal(readFileSync(join(workspace, "greeting"), "utf8"), "hello\n");
});
