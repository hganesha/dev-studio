import { DATA } from "./helpers.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KubernetesBatchAdapter, type KubernetesBatchConfig, type Kubectl } from "../adapters/runtime-kubernetes/index.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { checkedGit, run } from "../packages/common/fsutil.ts";
import type { LaunchSpec, PhysicalRuntimePlan } from "../packages/contracts/index.ts";

const image = "registry.test/studio/batch@sha256:" + "a".repeat(64);
const plan: PhysicalRuntimePlan = {
  id: "test", runtime: "kubernetes", runnerId: "batch", poolId: "batch", platform: { os: "linux", architecture: "amd64" },
  imageKey: image.split("@")[1], environmentDigest: "unused", dependencyCacheKey: "-", cacheStatus: "not-applicable",
  reuseStrategy: "exact-image", resources: { cpu: 1, memoryGB: 1, diskGB: 2, profile: "standard-implementation" },
  candidates: [], artifacts: [], estimatedProvisioningSeconds: 0,
};
const policy = { network: "restricted", privileged: false, allowPaths: [], denyPaths: [], cpu: 1, memoryGB: 1 };
const spec: LaunchSpec = { command: "sh", args: ["-c", "cat input; echo changed > output"], cwd: "/workspace", env: {} };
const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(DATA, "kube-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "source"), pod = join(root, "pod"), tmp = join(root, "tmp");
  for (const dir of [repo, pod, tmp]) mkdirSync(dir);
  await checkedGit(repo, "init", "-q");
  writeFileSync(join(repo, "input"), "pinned\n");
  await checkedGit(repo, "add", "input");
  await checkedGit(repo, "-c", "user.name=test", "-c", "user.email=qa@example.test", "commit", "-qm", "test");
  const config: KubernetesBatchConfig = { context: "fixture", namespace: "studio-batch", image, architecture: "amd64", deadlineSeconds: 120,
    networkPolicyQualified: true, commit: await checkedGit(repo, "rev-parse", "HEAD") };
  const state = { job: undefined as any, deletes: 0, insecure: false, changedImage: false, replacement: false,
    serviceMismatch: false, probeFailed: false, probes: 0, importFailed: false, deleteFailed: false, lostCreate: false, commands: 0 };
  const cli: Kubectl = async (full, input) => {
    assert.deepEqual(full.slice(0, 4), ["--context", "fixture", "--namespace", "studio-batch"]);
    const args = full.slice(4);
    if (args[0] === "get" && args[1] === "namespace") return ok({ metadata: { labels: { "pod-security.kubernetes.io/enforce": "restricted" } } });
    if (args[0] === "get" && args[1].startsWith("networkpolicies")) return ok({ items: [{ spec: {
      podSelector: {}, policyTypes: ["Egress", "Ingress"], ...(state.insecure && { egress: [{}] }),
    } }] });
    if (args[0] === "create") {
      state.job = JSON.parse(input!);
      state.job.metadata.uid = "job-uid";
      if (state.lostCreate) return { code: 1, stdout: "", stderr: "no reply" };
      return ok(state.job);
    }
    if (args[0] === "delete") {
      assert.equal(args[3], "devstudio.io/attempt=" + state.job.metadata.name);
      assert.ok(args.includes("--cascade=foreground") && args.includes("--wait=true"));
      state.deletes++;
      return { code: Number(state.deleteFailed), stdout: "", stderr: "" };
    }
    if (args[0] === "get" && args[1] === "pods") return ok({ items: [{
      metadata: { uid: state.replacement ? "replacement" : "pod-uid", name: "worker-pod",
        ownerReferences: [{ controller: true, kind: "Job", name: state.job.metadata.name, uid: "job-uid" }] },
      spec: state.job.spec.template.spec, status: { phase: "Running", containerStatuses: [
        { ready: true, restartCount: 0, name: "batch", imageID: state.changedImage ? "wrong" : image },
        ...state.job.spec.template.spec.containers.slice(1).map((c: any) => ({
          ready: true, restartCount: 0, name: c.name, imageID: state.serviceMismatch ? "wrong" : c.image,
        })),
      ] },
    }] });
    assert.equal(args[0], "exec");
    assert.ok(args.includes("worker-pod"));
    const [command, ...argv] = args.slice(args.indexOf("--") + 1);
    if (command === "bash") {
      assert.ok(argv[1].includes("127.0.0.1"));
      state.probes++;
      return { code: Number(state.probeFailed), stdout: "", stderr: "" };
    }
    assert.equal(command, "sh");
    // Run only the fixture's shell commands and real Git in a disposable local directory.
    if (argv[1].includes("source.bundle")) {
      if (state.importFailed) return { code: 1, stderr: "bad input", stdout: "" };
      argv[1] = argv[1].replaceAll("/tmp/", tmp + "/");
      if (process.platform === "darwin") argv[1] = argv[1].replace("sha256sum", "shasum -a 256");
    }
    state.commands++;
    return run("sh", argv, { cwd: pod, input, env: { PATH: process.env.PATH, HOME: tmp, GIT_ALLOW_PROTOCOL: "" } });
  };
  const cas = new ArtifactStore(root);
  const adapter = new KubernetesBatchAdapter(config, cas, cli);
  const provision = () => adapter.provision(plan, repo, { imageId: image });
  return { adapter, state, config, repo, pod, cas, cli, provision };
}

test("qualified batch runs a pinned Git tree, hydrates instructions and checkpoints the diff before cleanup", async t => {
  const { adapter, state, pod, cas, provision } = await fixture(t);
  assert.ok((await adapter.discover()).available);
  const handle = await provision();
  const job = state.job.spec;
  assert.equal(job.backoffLimit, 0);
  assert.equal(job.activeDeadlineSeconds, 120);
  assert.equal(job.template.spec.automountServiceAccountToken, false);
  assert.equal(job.template.spec.containers[0].resources.limits["ephemeral-storage"], "2Gi");
  await assert.rejects(handle.runCommand!("true"), /unenforced/);
  await assert.rejects(adapter.enforce(handle, { ...policy, privileged: true }), /security policy/);
  await adapter.enforce(handle, policy);
  await assert.rejects(adapter.hydrate(handle, { contextBundle: {} as any, instructionFiles: { "context.json": "bad" } }), /closed/);
  await adapter.hydrate(handle, { contextBundle: {} as any, instructionFiles: { "task.md": "fixture" } });
  assert.equal(readFileSync(join(pod, ".devstudio", "task.md"), "utf8"), "fixture");
  await assert.rejects(adapter.launch(handle, { ...spec, keepStdinOpen: true }, () => {}, () => {}), /non-interactive/);
  const lines: string[] = [];
  const code = await new Promise<number | null>((done, reject) =>
    adapter.launch(handle, spec, (_stream, line) => lines.push(line), done).catch(reject));
  assert.equal(code, 0);
  assert.deepEqual(lines, ["pinned"]);
  assert.equal((await handle.runCommand!("cat output")).stdout, "changed\n");
  const patch = cas.get((await adapter.checkpoint(handle)).artifact.uri)!.toString();
  assert.match(patch, /\+changed/);
  assert.doesNotMatch(patch, /\.devstudio/);
  await adapter.release(handle);
  await adapter.release(handle);
  assert.equal(state.deletes, 1);
  assert.equal((await adapter.inspect(handle)).alive, false);
});

test("Kubernetes batch rejects unsupported capabilities, mutable images, policy drift and changed source before creation", async t => {
  const { adapter, state, config, repo, cas, cli, provision } = await fixture(t);
  assert.throws(() => new KubernetesBatchAdapter({ ...config, image: "registry.test/studio:latest" }, cas, cli), /qualified/);
  await assert.rejects(adapter.provision(plan, repo, { imageId: image, modelAccess: true }), /Unsupported/);
  await assert.rejects(adapter.provision({ ...plan, serviceSpecs: [{} as any] }, repo, { imageId: image }), /Unsupported/);
  state.insecure = true;
  assert.equal((await adapter.discover()).available, false);
  await assert.rejects(provision(), /deny-all/);
  state.insecure = false;
  await assert.rejects(new KubernetesBatchAdapter({ ...config, commit: "0".repeat(40) }, cas, cli).provision(plan, repo, { imageId: image }), /pinned/);
  writeFileSync(join(repo, "untracked"), "secret");
  await assert.rejects(provision(), /clean/);
  assert.equal(state.job, undefined);
});

test("ambiguous creation, unexpected runtime digest and import failure each remove only the owned Job", async t => {
  const { state, provision } = await fixture(t);
  state.lostCreate = true;
  await assert.rejects(provision(), /create failed/);
  state.lostCreate = false;
  state.changedImage = true;
  await assert.rejects(provision(), /approved image/);
  state.changedImage = false;
  state.importFailed = true;
  await assert.rejects(provision(), /source import/);
  assert.equal(state.commands, 0);
  assert.equal(state.deletes, 3);
});

test("node loss fences a replacement pod and cleanup can be retried after cancellation", async t => {
  const { adapter, state, provision } = await fixture(t);
  const handle = await provision();
  await adapter.enforce(handle, policy);
  state.replacement = true;
  assert.equal((await adapter.inspect(handle)).alive, false);
  await assert.rejects(handle.runCommand!("true"), /replaced/);
  await assert.rejects(adapter.checkpoint(handle), /replaced/);
  state.deleteFailed = true;
  await assert.rejects(adapter.terminate(handle), /cleanup failed/);
  state.deleteFailed = false;
  await adapter.release(handle);
  assert.equal(state.deletes, 2);
  assert.equal(state.commands, 1, "no command sent to the replacement pod");
});

test("cancelling an in-flight command suppresses late output and reports an interrupted result", async t => {
  const { config, cli, cas, repo } = await fixture(t);
  let signal!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { signal = resolve; });
  const paused = new Promise<void>(resolve => { finish = resolve; });
  const adapter = new KubernetesBatchAdapter(config, cas, async (args, input, timeout) => {
    if (args.at(-1) === "simulated-long-command") {
      signal();
      await paused;
      return { code: 0, stdout: "stale", stderr: "" };
    }
    return cli(args, input, timeout);
  });
  const handle = await adapter.provision(plan, repo, { imageId: image });
  await adapter.enforce(handle, policy);
  const lines: string[] = [];
  const result = new Promise<number | null>((done, reject) =>
    adapter.launch(handle, { ...spec, args: ["-c", "simulated-long-command"] }, (_stream, line) => lines.push(line), done).catch(reject));
  await started;
  await adapter.terminate(handle);
  finish();
  assert.equal(await result, null);
  assert.deepEqual(lines, []);
});

const service = { componentId: "service.redis", image: "registry.test/services/redis@sha256:" + "b".repeat(64),
  healthcheck: "redis-cli ping", port: 6379, command: ["redis-server", "--dir", "/tmp"] };
const locked = { imageId: image, serviceImageIds: { [service.componentId]: service.image } };
const servicePlan = { ...plan, serviceSpecs: [service] };

test("service pods reserve separate resources, isolate storage and expose only per-attempt loopback bindings", async t => {
  const { config, cli, cas, repo, state } = await fixture(t);
  const adapter = new KubernetesBatchAdapter({ ...config, services: [service] }, cas, cli);
  const handle = await adapter.provision(servicePlan, repo, locked);
  await adapter.enforce(handle, policy);
  assert.equal(state.probes, 1);
  assert.deepEqual(handle.bindings, [{ kind: "service", name: "service.redis", endpoint: "127.0.0.1:6379", isolation: "per-attempt" }]);
  assert.deepEqual(handle.serviceImageIds, locked.serviceImageIds);
  const [batch, redis] = state.job.spec.template.spec.containers;
  assert.ok(batch.env.some((e: any) => e.name === "DEVSTUDIO_REDIS_HOST" && e.value === "127.0.0.1"));
  assert.equal(redis.resources.limits.cpu, "750m");
  assert.equal(redis.securityContext.readOnlyRootFilesystem, true);
  assert.deepEqual(redis.volumeMounts, [{ name: "svc-0", mountPath: "/tmp" }]);
  assert.deepEqual(redis.readinessProbe.exec.command, ["sh", "-ceu", "redis-cli ping"]);
  state.serviceMismatch = true;
  await assert.rejects(handle.runCommand!("true"), /approved image/);
  await adapter.terminate(handle);
  assert.equal(state.deletes, 1);
});

test("service configuration, digest and probe failures block workloads and clean up only created resources", async t => {
  const { config, cli, cas, repo, state } = await fixture(t);
  const adapter = new KubernetesBatchAdapter({ ...config, services: [service] }, cas, cli);
  await assert.rejects(adapter.provision(servicePlan, repo, { imageId: image }), /Unsupported/);
  await assert.rejects(adapter.provision({ ...plan, serviceSpecs: [{ ...service, command: ["unapproved"] }] }, repo, locked), /Unsupported/);
  const password = { ...service, passwordEnv: "REDIS_PASSWORD" };
  await assert.rejects(new KubernetesBatchAdapter({ ...config, services: [password] }, cas, cli)
    .provision({ ...plan, serviceSpecs: [password] }, repo, locked), /Unsupported/);
  assert.equal(state.job, undefined);
  state.serviceMismatch = true;
  await assert.rejects(adapter.provision(servicePlan, repo, locked), /approved image/);
  state.serviceMismatch = false;
  state.probeFailed = true;
  await assert.rejects(adapter.provision(servicePlan, repo, locked), /loopback/);
  assert.equal(state.deletes, 2);
  assert.equal(state.commands, 0);
});

test("interactive exec streams lines and forwards input and EOF", async t => {
  const { config, cli, cas, repo, state } = await fixture(t);
  const messages: (string | null)[] = [], lines: string[] = [];
  let code: number | null | undefined;
  let closed = false;
  const adapter = new KubernetesBatchAdapter({ ...config, interactive: true }, cas, cli, (args, line, exit) => {
    assert.deepEqual(args.slice(4), ["exec", "-i", "worker-pod", "-c", "batch", "--", "cat"]);
    return {
      pid: 22,
      async send(text) {
        messages.push(text);
        if (text === null) exit(0);
        else line("stdout", text.trim());
      },
      close() { closed = true; },
    };
  });
  const handle = await adapter.provision(plan, repo, { imageId: image });
  await adapter.enforce(handle, policy);
  await adapter.launch(handle, { command: "cat", args: [], cwd: "/workspace", env: {}, keepStdinOpen: true, stdin: "first\n" },
    (_stream, value) => lines.push(value), value => { code = value; });
  assert.deepEqual(lines, ["first"]);
  await adapter.writeInput(handle, "second\n");
  await adapter.writeInput(handle, null);
  assert.deepEqual(messages, ["first\n", "second\n", null]);
  assert.deepEqual(lines, ["first", "second"]);
  assert.equal(code, 0);
  await assert.rejects(adapter.writeInput(handle, "late"), /closed/);
  await adapter.release(handle);
  assert.equal(closed, true);
  assert.equal(state.deletes, 1);
});

test("a stale interactive session never sends input to a replacement pod", async t => {
  const { config, cli, cas, repo, state } = await fixture(t);
  let closed = false;
  const adapter = new KubernetesBatchAdapter({ ...config, interactive: true }, cas, cli, (_args, _line, exit) => ({
    pid: 100, async send() { assert.fail("stale input"); }, close() { closed = true; exit(null); },
  }));
  const handle = await adapter.provision(plan, repo, { imageId: image });
  await adapter.enforce(handle, policy);
  let code: number | null | undefined;
  await adapter.launch(handle, { ...spec, keepStdinOpen: true }, () => {}, value => { code = value; });
  state.replacement = true;
  await assert.rejects(adapter.writeInput(handle, "private"), /replaced/);
  await adapter.terminate(handle);
  assert.equal(closed, true);
  assert.equal(code, null);
});
