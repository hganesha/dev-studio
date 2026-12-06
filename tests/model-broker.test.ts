import { DATA } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeAdapter } from "../adapters/harness-claude/index.ts";
import { codexAdapter, codexBrokerArgs } from "../adapters/harness-codex/index.ts";
import { bindCredential, createHarnessHome, credentialVariables, launchSecrets, MODEL_BROKER_PLACEHOLDER, releaseHarnessCredentials } from "../adapters/harness-common/credentials.ts";
import { DockerRuntimeAdapter, modelBrokerRoute } from "../adapters/runtime-docker/index.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { run } from "../packages/common/fsutil.ts";
import { ComponentRegistry } from "../packages/environment-factory/component-registry.ts";
import { EnvironmentFactory } from "../packages/environment-factory/index.ts";
import { declaredRunners } from "../packages/environment-factory/runner-registry.ts";
import { loadPolicy } from "../packages/policy-engine/policy.ts";
import { BRIEF_SAMPLES } from "../packages/prompts/samples.ts";
import type { LaunchSpec, PhysicalRuntimePlan, RuntimeHandle } from "../packages/contracts/index.ts";

/**
 * model-broker: a Docker run bound to a model connection points its harness at Studio's model proxy, which signs every model
 * request with the connection's key. The harness holds a placeholder, never the connection's key nor the runner's own.
 */
const CONNECTION_KEY = "sk-fixture-CONNECTION-0123456789abcdef";
const RUNNER_KEY = "sk-fixture-RUNNER-fedcba9876543210";
const BROKER = "http://ctr-proof-model-proxy:8080/broker/mc-proof";

function dockerRuntime(provider: "anthropic" | "openai"): RuntimeHandle {
  const workspacePath = join(DATA, `workspace-${randomUUID()}`);
  mkdirSync(join(workspacePath, ".devstudio", "home"), { recursive: true });
  return { runtimeId: "ctr-proof", runtime: "docker", workspacePath, env: { DEVSTUDIO_MODEL_PROXY: "http://ctr-proof-model-proxy:8080" },
    modelBroker: { connectionId: "mc-proof", provider, baseUrl: BROKER } };
}

/** Sets the runner's own credentials for the length of `body`, to prove a brokered run never picks them up. */
async function withRunnerCredentials<T>(body: () => Promise<T>): Promise<T> {
  const names = [...new Set([...credentialVariables.claude, ...credentialVariables.codex, "DEVSTUDIO_CLAUDE_CREDENTIAL", "DEVSTUDIO_CODEX_CREDENTIAL"])];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  for (const name of [...credentialVariables.claude, ...credentialVariables.codex]) process.env[name] = RUNNER_KEY;
  try { return await body(); } finally {
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
}

const leaks = (launch: LaunchSpec) => JSON.stringify(launch).includes(RUNNER_KEY) || JSON.stringify(launch).includes(CONNECTION_KEY);

test("a brokered Claude run gets the proxy's broker route and a placeholder key, never the runner's credentials", async () => {
  await withRunnerCredentials(async () => {
    const runtime = dockerRuntime("anthropic");
    createHarnessHome(runtime);
    try {
      const claude = claudeAdapter();
      const bound = bindCredential(runtime, { id: "claude", credentialEnv: credentialVariables.claude, credentialFiles: [".claude/.credentials.json"] });
      assert.equal(bound.ok, true, bound.detail);
      assert.match(bound.detail, /signed by Studio's model proxy with connection mc-proof/);
      const launch = await claude.prepare(structuredClone(BRIEF_SAMPLES.feature), runtime);
      assert.equal(launch.env.ANTHROPIC_BASE_URL, BROKER);
      assert.equal(launch.env.ANTHROPIC_API_KEY, MODEL_BROKER_PLACEHOLDER);
      for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "OPENROUTER_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) assert.equal(launch.env[name], undefined, name);
      assert.ok(!leaks(launch), "no key of the runner's own reaches the harness");
      assert.deepEqual(launchSecrets(runtime), [], "a brokered run holds no secret to redact");
    } finally { releaseHarnessCredentials(runtime); }
  });
});

test("a brokered Codex run (exec and App Server) points a provider of its own at the broker route", async () => {
  await withRunnerCredentials(async () => {
    const expected = ["-c", 'model_provider="devstudio_broker"', "-c", 'model_providers.devstudio_broker.name="Studio model proxy"',
      "-c", `model_providers.devstudio_broker.base_url="${BROKER}/v1"`, "-c", 'model_providers.devstudio_broker.wire_api="responses"',
      "-c", 'model_providers.devstudio_broker.env_key="OPENAI_API_KEY"', "-c", "model_providers.devstudio_broker.requires_openai_auth=false"];
    for (const integrationId of ["codex.exec", "codex.app-server"] as const) {
      const runtime = dockerRuntime("openai");
      createHarnessHome(runtime);
      try {
        const bound = bindCredential(runtime, { id: "codex", credentialEnv: credentialVariables.codex, credentialFiles: [".codex/auth.json"] });
        assert.equal(bound.ok, true, bound.detail);
        const launch = await codexAdapter({ integrationId, approvalCommands: [] }).prepare(structuredClone(BRIEF_SAMPLES.feature), runtime);
        const at = launch.args.indexOf('model_provider="devstudio_broker"') - 1;
        assert.ok(at >= 0, `${integrationId}: ${launch.args.join(" ")}`);
        assert.deepEqual(launch.args.slice(at, at + expected.length), expected, integrationId);
        assert.equal(launch.env.OPENAI_API_KEY, MODEL_BROKER_PLACEHOLDER);
        assert.equal(launch.env.CODEX_API_KEY, undefined);
        assert.ok(!leaks(launch), `${integrationId}: no key of the runner's own reaches the harness`);
      } finally { releaseHarnessCredentials(runtime); }
    }
    assert.deepEqual(codexBrokerArgs({ ...dockerRuntime("openai"), modelBroker: undefined }), [], "legacy: no broker, no provider override");
    assert.throws(() => codexBrokerArgs(dockerRuntime("anthropic")), /Codex cannot use a anthropic model connection/);
  });
});

test("a harness bound to another provider's broker, and a legacy run, keep their own credential rules", async () => {
  await withRunnerCredentials(async () => {
    const wrong = dockerRuntime("openai");
    createHarnessHome(wrong);
    try {
      const bound = bindCredential(wrong, { id: "claude", credentialEnv: credentialVariables.claude, credentialFiles: [] });
      assert.deepEqual([bound.ok, bound.detail], [false, "claude on docker: Studio's model proxy signs openai requests, which claude does not make"]);
    } finally { releaseHarnessCredentials(wrong); }
    const legacy: RuntimeHandle = { ...dockerRuntime("anthropic"), modelBroker: undefined };
    createHarnessHome(legacy);
    try {
      const bound = bindCredential(legacy, { id: "claude", credentialEnv: credentialVariables.claude, credentialFiles: [] });
      assert.deepEqual([bound.ok, bound.detail], [true, "claude on docker: ANTHROPIC_API_KEY configured"]);
      const launch = await claudeAdapter().prepare(structuredClone(BRIEF_SAMPLES.feature), legacy);
      assert.equal(launch.env.ANTHROPIC_API_KEY, RUNNER_KEY, "legacy: the runner's key, as before");
      assert.equal(launch.env.ANTHROPIC_BASE_URL, undefined);
    } finally { releaseHarnessCredentials(legacy); }
  });
});

test("the planner limits a brokered Docker run's egress to the connection's hosts, on the runners the broker serves only", () => {
  const registry = new ComponentRegistry();
  const runner = (runnerId: string) => ({ ...declaredRunners()[0], runnerId, platform: { os: "linux" as const, architecture: "amd64" as const }, runtimes: ["docker" as const],
    declaredOnly: false, status: "ready" as const, networkProfiles: ["restricted", "approved-model-endpoints"], securityProfiles: ["standard"] });
  const base = { repositoryId: "fixture", commit: "HEAD", platform: runner("x").platform, requireLive: true, network: "approved-model-endpoints", harness: "claude" as const };
  const local = new EnvironmentFactory(registry, loadPolicy("default"), () => [runner("local-docker")]);
  const brokered = local.compile({ ...base, modelHosts: ["gateway.example.test"], modelBroker: { connectionId: "mc-proof", runnerIds: ["local-docker"] } });
  assert.equal(brokered.status, "compiled", brokered.blockedReasons.join("; "));
  assert.deepEqual(brokered.physicalPlan?.modelHosts, ["gateway.example.test"], "only the connection's hosts: the harness never calls its own provider");
  assert.deepEqual(brokered.physicalPlan?.modelBroker, { connectionId: "mc-proof" });

  const remote = new EnvironmentFactory(registry, loadPolicy("default"), () => [runner("pool-docker")]);
  const elsewhere = remote.compile({ ...base, modelHosts: ["gateway.example.test"], modelBroker: { connectionId: "mc-proof", runnerIds: ["local-docker"] } });
  assert.deepEqual(elsewhere.physicalPlan?.modelHosts, ["gateway.example.test", "api.anthropic.com"], "a runner the broker does not serve keeps the runner's key path");
  assert.equal(elsewhere.physicalPlan?.modelBroker, undefined);

  const legacy = local.compile(base);
  assert.deepEqual([legacy.physicalPlan?.modelHosts, legacy.physicalPlan?.modelBroker], [["api.anthropic.com"], undefined], "legacy: no connection, unchanged");
});

test("the Docker runtime builds a broker route only for the connection its approved plan names", () => {
  const plan = { modelBroker: { connectionId: "mc-proof" } } as PhysicalRuntimePlan;
  const grant = { connectionId: "mc-proof", provider: "anthropic" as const, origin: "https://gateway.example.test/anthropic", key: CONNECTION_KEY };
  assert.deepEqual(modelBrokerRoute(plan, { modelAccess: true, modelBroker: grant }), { id: "mc-proof", origin: grant.origin, header: "x-api-key", key: CONNECTION_KEY });
  assert.equal(modelBrokerRoute(plan, { modelAccess: true, modelBroker: { ...grant, provider: "openai", origin: "https://api.openai.com" } })?.header, "authorization");
  assert.throws(() => modelBrokerRoute(plan, { modelAccess: true, modelBroker: { ...grant, connectionId: "mc-other" } }), /does not match the approved runtime plan/);
  assert.throws(() => modelBrokerRoute(plan, { modelAccess: true }), /does not match the approved runtime plan/);
  assert.throws(() => modelBrokerRoute({} as PhysicalRuntimePlan, { modelAccess: true, modelBroker: grant }), /does not match the approved runtime plan/);
  assert.throws(() => modelBrokerRoute(plan, { modelBroker: grant }), /invalid model broker grant/, "a broker needs the model proxy");
  assert.equal(modelBrokerRoute({} as PhysicalRuntimePlan, { modelAccess: true }), undefined, "legacy: no broker");
  assert.equal(modelBrokerRoute(plan, { imageId: "sha256:x" }), undefined, "verifying the same plan starts no model proxy, so it needs no route");
});

/**
 * Live proof, opt-in (DEVSTUDIO_TEST_MODEL_BROKER=1, Docker and outbound HTTPS to api.openai.com): the proxy container gets the
 * connection's key from a mounted file that is gone from the host once read; neither container's configuration nor the
 * harness's environment holds it; and a request the harness makes with its placeholder reaches OpenAI signed with the
 * connection's key (OpenAI's 401 names the key it was given, masked).
 */
test("a brokered Docker run sends model traffic through the broker with the connection's key and none of its own", {
  skip: process.env.DEVSTUDIO_TEST_MODEL_BROKER !== "1", timeout: 180_000,
}, async () => {
  const dir = join(DATA, "broker-workspace");
  mkdirSync(dir);
  const imageKey = "sha256:" + randomUUID().replaceAll("-", "");
  const adapter = new DockerRuntimeAdapter(new ArtifactStore(DATA));
  const plan: PhysicalRuntimePlan = {
    id: "broker-proof", runtime: "docker", runnerId: "local-docker", poolId: "local", imageKey, dependencyCacheKey: "-", environmentDigest: "broker-proof",
    cacheStatus: "miss", reuseStrategy: "component-composition", candidates: [], estimatedProvisioningSeconds: 1,
    resources: { cpu: 1, memoryGB: 1, diskGB: 5, profile: "standard-implementation" },
    // the runtime's reachability check needs bash, which Alpine lacks
    artifacts: [{ kind: "dockerfile", name: "Dockerfile", content: "FROM node:22-bookworm-slim\n" }],
    modelHosts: ["api.openai.com"], modelBroker: { connectionId: "mc-proof" },
  };
  const brokerFiles = () => readdirSync(tmpdir()).filter(name => name.startsWith("devstudio-model-broker-"));
  const before = brokerFiles();
  let runtime: RuntimeHandle | undefined;
  await withRunnerCredentials(async () => {
    try {
      runtime = await adapter.provision(plan, dir, { modelAccess: true,
        modelBroker: { connectionId: "mc-proof", provider: "openai", origin: "https://api.openai.com", key: CONNECTION_KEY } });
      assert.match(runtime.modelBroker?.baseUrl ?? "", /^http:\/\/ctr-[a-z0-9-]+-model-proxy:8080\/broker\/mc-proof$/);
      assert.deepEqual(brokerFiles(), before, "the key file is removed from the host once the proxy has read it");
      const enforcement = await adapter.enforce(runtime, { network: "approved-model-endpoints", allowPaths: [dir], denyPaths: [], privileged: false, cpu: 1, memoryGB: 1 });
      assert.ok(enforcement.enforced.includes("model requests signed by Studio's model proxy with connection mc-proof"), enforcement.enforced.join(", "));
      for (const container of [runtime.runtimeId, `${runtime.runtimeId}-model-proxy`]) {
        const inspected = await run("docker", ["inspect", container]);
        assert.equal(inspected.code, 0, inspected.stderr);
        assert.ok(!inspected.stdout.includes(CONNECTION_KEY) && !inspected.stdout.includes(RUNNER_KEY), `docker inspect ${container} shows no key`);
      }

      // the harness's own launch: the Codex App Server environment, run through the runtime as a harness would be
      createHarnessHome(runtime);
      assert.equal(bindCredential(runtime, { id: "codex", credentialEnv: credentialVariables.codex, credentialFiles: [".codex/auth.json"] }).ok, true);
      const launch = await codexAdapter({ integrationId: "codex.app-server", approvalCommands: [] }).prepare(structuredClone(BRIEF_SAMPLES.feature), runtime);
      const base = /base_url="([^"]+)"/.exec(launch.args.join(" "))?.[1];
      assert.equal(base, runtime.modelBroker!.baseUrl + "/v1");
      const lines: string[] = [];
      const exit = new Promise<number | null>(resolve => void adapter.launch(runtime!, {
        ...launch, command: "node", keepStdinOpen: false, args: ["-e", [
          "const env = Object.entries(process.env).map(([k, v]) => k + '=' + v).join('\\n');",
          "fetch(process.argv[1] + '/models', { headers: { authorization: 'Bearer ' + process.env.OPENAI_API_KEY } })",
          "  .then(async r => console.log(JSON.stringify({ status: r.status, body: await r.text(), env })), e => console.log(JSON.stringify({ error: String(e), env })));",
        ].join("\n"), base!],
      }, (_stream, line) => lines.push(line), resolve));
      assert.equal(await exit, 0, lines.join("\n"));
      const result = JSON.parse(lines.find(line => line.startsWith("{")) ?? "{}");
      assert.ok(!result.error, result.error);
      assert.ok(!result.env.includes(CONNECTION_KEY) && !result.env.includes(RUNNER_KEY), "the harness's environment holds no key");
      assert.match(result.env, /OPENAI_API_KEY=studio-model-proxy/);
      assert.equal(result.status, 401, result.body);
      assert.match(result.body, /invalid_api_key/);
      // OpenAI echoes the start and end of the key it was sent: the connection's, not the placeholder or the runner's
      assert.ok(result.body.includes(`${CONNECTION_KEY.slice(0, 8)}${"*".repeat(CONNECTION_KEY.length - 12)}${CONNECTION_KEY.slice(-4)}`), result.body);
      assert.ok(!result.body.includes("studio-model-proxy") && !result.body.includes("9876543210"), result.body);
    } finally {
      if (runtime) await adapter.release(runtime);
      await run("docker", ["image", "rm", "devstudio/env:" + imageKey.slice(7, 19)]);
    }
  });
  assert.ok(!existsSync(join(DATA, "broker-workspace", ".devstudio", "model-brokers.json")));
});
