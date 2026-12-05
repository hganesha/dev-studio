import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { createPlatform, type Platform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { SECRET_NAMES, SecretStore, scrubSecrets } from "../packages/persistence/secrets.ts";
import { ROOT } from "../packages/common/fsutil.ts";
import { RunnerJobs } from "../packages/runner-transport/jobs.ts";
import { exportWorkspace } from "../packages/runner-transport/workspace.ts";
import { PullRuntimeAdapter } from "../adapters/runtime-remote/transport.ts";
import { RunnerWorker } from "../apps/runner-daemon/src/worker.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import type { PhysicalRuntimePlan } from "../packages/contracts/index.ts";
import type { PlanProposer, PlanProposerInput } from "../packages/planning-engine/plan-proposer.ts";

// Remediation item 7.4: per-environment and per-runner secrets. Every value below is a synthetic sentinel; the tests assert
// that it appears in no API response, ledger event, artifact, task brief, context bundle or state file, on error paths too.

const sentinel = (label: string) => `devstudio-${label}-${randomUUID().replaceAll("-", "")}`;
const keyFile = () => join(mkdtempSync(join(tmpdir(), "devstudio-key-")), "secrets.key");
const mode = (path: string) => statSync(path).mode & 0o777;

/** Every file under a directory that contains the text. */
function filesContaining(root: string, text: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const st = statSync(path, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isDirectory()) { if (name !== "node_modules") walk(path); }
      else if (st.isFile() && st.size < 32 * 1024 * 1024 && readFileSync(path).includes(text)) out.push(path);
    }
  };
  walk(root);
  return out;
}

test("the store encrypts each value under a key kept outside the data directory, 0600, bound to its slot", () => {
  const data = mkdtempSync(join(DATA, "store-"));
  const key = keyFile();
  const value = sentinel("unit");
  assert.throws(() => new SecretStore(data, join(data, "keys", "secrets.key")), /outside the data directory/);
  const store = new SecretStore(data, key);
  assert.equal(existsSync(key), false, "nothing is created until a secret is set");
  assert.deepEqual(store.set({ kind: "environment", id: "staging" }, "registry-token", value, "alice").replaced, false);
  assert.equal(mode(store.path), 0o600);
  assert.equal(mode(key), 0o600);
  assert.equal(readFileSync(store.path, "utf8").includes(value), false, "the value is not stored in clear");
  assert.equal(filesContaining(data, value).length, 0, "nothing in the data directory holds the value");
  assert.deepEqual(Object.keys(store.list()[0]).sort(), ["label", "name", "scope", "updatedAt", "updatedBy"], "metadata only");

  // resolution order: environment, then runner, then the server variable
  const runnerValue = sentinel("runner"), serverValue = sentinel("server");
  store.set({ kind: "runner", id: "builder-07" }, "registry-token", runnerValue, "alice");
  const env = { DEVSTUDIO_UNIT_TOKEN: serverValue };
  assert.deepEqual(store.resolve("registry-token", { environmentId: "staging", runnerId: "builder-07" }, { variable: "DEVSTUDIO_UNIT_TOKEN", env }),
    { value, source: { kind: "environment", id: "staging" } });
  assert.deepEqual(store.resolve("registry-token", { environmentId: "other", runnerId: "builder-07" }, { variable: "DEVSTUDIO_UNIT_TOKEN", env })?.source, { kind: "runner", id: "builder-07" });
  assert.deepEqual(store.resolve("registry-token", { runnerId: "builder-99" }, { variable: "DEVSTUDIO_UNIT_TOKEN", env }), { value: serverValue, source: { kind: "server-env", id: "DEVSTUDIO_UNIT_TOKEN" } });
  assert.equal(store.resolve("registry-token", { runnerId: "builder-99" }, { variable: "DEVSTUDIO_UNIT_TOKEN", env: {} }), undefined);

  // a value moved to another slot does not decrypt; a missing key says so without the value
  const raw = JSON.parse(readFileSync(store.path, "utf8"));
  raw.entries["runner:intruder:registry-token"] = raw.entries["environment:staging:registry-token"];
  writeFileSync(store.path, JSON.stringify(raw));
  assert.throws(() => new SecretStore(data, key).resolve("registry-token", { runnerId: "intruder" }), (e: Error) => /cannot be read/.test(e.message) && !e.message.includes(value));
  assert.throws(() => new SecretStore(data, keyFile()).resolve("registry-token", { environmentId: "staging" }), (e: Error) => /key .* is missing/.test(e.message) && !e.message.includes(value));
  assert.throws(() => store.set({ kind: "runner", id: "x" }, "registry-token", `${value} with spaces`, "alice"), (e: Error) => !e.message.includes(value));

  // a remote runner only ever gets its own environment's and runner's secrets, and only kinds that opt in
  assert.deepEqual(store.forRunner({ runnerId: "builder-07", environmentId: "staging" }), {}, "the registry token never leaves the controller");
  assert.deepEqual(store.forRunner({ runnerId: "builder-07" }, { "registry-token": { label: "x", use: "x", runnerEnv: "NPM_TOKEN" } }), {},
    "naming a variable is not enough: a kind with no reach stays on the controller");
  const kinds = { "registry-token": { label: "x", use: "x", reach: "runner-checks" as const, runnerEnv: "NPM_TOKEN" } };
  assert.deepEqual(store.forRunner({ runnerId: "builder-07", environmentId: "staging" }, kinds), { NPM_TOKEN: value }, "the environment wins");
  assert.deepEqual(store.forRunner({ runnerId: "builder-07" }, kinds), { NPM_TOKEN: runnerValue });
  assert.deepEqual(store.forRunner({ runnerId: "builder-42" }, kinds), {}, "another runner's secret is not sent, nor the server's");
  assert.deepEqual(store.removeAll({ kind: "runner", id: "builder-07" }), ["registry-token"]);
  assert.equal(scrubSecrets(`token=${value};`, [value]), "token=[secret];");
});

// ───────── the API: write-only, human-only, gone with its owner ─────────

const ADMIN = "synthetic_admin_token_for_loopback_tests_only_0001";
const RUNNER = "synthetic_runner_token_for_loopback_tests_only_0001";
async function securedApp(p: Platform, runnerId: string) {
  const app = Fastify();
  installAccess(app, parseCredentials([{ id: "alice", role: "admin", token: ADMIN }, { id: runnerId, role: "runner", runnerId, token: RUNNER }]));
  await registerRoutes(app, p);
  // a route that would leak, to prove the response hook scrubs whatever a handler returns
  app.get("/api/test/echo", async () => ({ text: `oops ${p.secrets.list().length ? p.secrets.resolve("registry-token", { environmentId: "staging" })?.value : ""}` }));
  const responses: string[] = [];
  const call = async (method: string, url: string, payload?: unknown, token = ADMIN) => {
    const res = await app.inject({ method: method as any, url, payload: payload as any, headers: { authorization: `Bearer ${token}` } });
    responses.push(res.body);
    return res;
  };
  return { app, call, responses };
}

test("secrets are set, replaced and removed by a signed-in person, shown only as set, and deleted with their environment or runner", { timeout: 60_000 }, async () => {
  const p = await createPlatform({ dataDir: join(DATA, "api"), reconcile: false, secretsKeyFile: keyFile() });
  const runnerId = "secret-runner";
  p.store.mutate(s => { s.runners[runnerId] = { ...p.local, runnerId, poolId: "build-farm", lastHeartbeat: new Date().toISOString() }; });
  const { app, call, responses } = await securedApp(p, runnerId);
  const first = sentinel("first"), second = sentinel("second"), runnerValue = sentinel("runner");

  assert.equal((await call("PUT", "/api/settings/environments/staging", { name: "Staging", runtime: "remote", pool: "build-farm" })).statusCode, 200);
  const set = await call("PUT", "/api/settings/environments/staging/secrets/registry-token", { value: first });
  assert.equal(set.statusCode, 200, set.body);
  assert.deepEqual(Object.keys(set.json()).sort(), ["name", "replaced", "set", "updatedAt", "updatedBy"]);
  assert.equal(set.json().updatedBy, "alice");
  const replaced = await call("PUT", "/api/settings/environments/staging/secrets/registry-token", { value: second });
  assert.equal(replaced.json().replaced, true);
  assert.equal(p.secrets.resolve("registry-token", { environmentId: "staging" })?.value, second, "replace takes effect");
  assert.equal((await call("PUT", `/api/settings/runners/${runnerId}/secrets/registry-token`, { value: runnerValue })).statusCode, 200);

  // error paths never repeat the value
  const spaced = await call("PUT", "/api/settings/environments/staging/secrets/registry-token", { value: `${first} ${second}` });
  assert.equal(spaced.statusCode, 400);
  const unknownName = await call("PUT", "/api/settings/environments/staging/secrets/github-token", { value: first });
  assert.equal(unknownName.statusCode, 400);
  const unknownOwner = await call("PUT", "/api/settings/environments/nowhere/secrets/registry-token", { value: first });
  assert.equal(unknownOwner.statusCode, 404);
  const byRunner = await call("PUT", `/api/settings/runners/${runnerId}/secrets/registry-token`, { value: first }, RUNNER);
  assert.equal(byRunner.statusCode, 403, "a runner identity cannot set secrets");
  const anonymous = Fastify(); await registerRoutes(anonymous, p);
  const unsigned = await anonymous.inject({ method: "PUT", url: "/api/settings/environments/staging/secrets/registry-token", payload: { value: first } });
  responses.push(unsigned.body);
  assert.equal(unsigned.statusCode, 403, "with no sign-in configured there is no person to record, so secrets cannot be changed");
  assert.match(unsigned.json().error, /signed-in person/);

  const view = await call("GET", "/api/settings/environments");
  const staging = view.json().environments.find((e: any) => e.id === "staging");
  assert.deepEqual(staging.secrets.map((s: any) => [s.name, s.set, s.updatedBy]), [["registry-token", true, "alice"]]);
  assert.ok(view.json().runners.find((r: any) => r.runnerId === runnerId).secrets[0].set);
  for (const url of ["/api/settings/environments", "/api/runners", "/api/overview", "/api/events?limit=500"]) await call("GET", url);

  // the scrubbing hook: even a response that would carry a value does not
  assert.equal((await call("GET", "/api/test/echo")).json().text, "oops [secret]");
  responses.pop();

  // removing: by name, then with the owner
  assert.equal((await call("DELETE", "/api/settings/environments/staging/secrets/registry-token")).statusCode, 200);
  assert.equal((await call("DELETE", "/api/settings/environments/staging/secrets/registry-token")).statusCode, 404);
  assert.equal((await call("PUT", "/api/settings/environments/staging/secrets/registry-token", { value: first })).statusCode, 200);
  assert.equal((await call("DELETE", "/api/settings/environments/staging")).statusCode, 200);
  assert.equal(p.secrets.list({ kind: "environment", id: "staging" }).length, 0, "deleting an environment deletes its secrets");
  assert.equal((await call("DELETE", `/api/runners/${p.local.runnerId}`)).statusCode, 400, "this machine's runner cannot be removed");
  assert.equal((await call("DELETE", `/api/runners/${runnerId}`)).statusCode, 200);
  assert.equal(p.secrets.list().length, 0, "deleting a runner deletes its secrets");
  assert.equal(p.store.state.runners[runnerId], undefined);

  for (const value of [first, second, runnerValue]) {
    assert.deepEqual(responses.filter(body => body.includes(value)), [], "no API response carries a value");
    assert.deepEqual(filesContaining(p.dataDir, value), [], "no file in the data directory (state, ledger, artifacts, secrets.json) holds it");
  }
  const kinds = p.ledger.query({}).filter(e => e.eventType.startsWith("settings.secret") || e.eventType === "runner.removed").map(e => e.eventType);
  assert.ok(kinds.includes("settings.secret.set") && kinds.includes("settings.secret.removed") && kinds.includes("runner.removed"), "changes are recorded, without values");
  await app.close(); await anonymous.close();
});

// ───────── point of use: publishing with an environment's token ─────────

async function startRegistry(token: string) {
  const docs = new Map<string, any>(), files = new Map<string, Buffer>();
  let address = "";
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const send = (status: number, body?: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(body === undefined ? "" : JSON.stringify(body)); };
    if (req.method !== "GET" && req.headers.authorization !== `Bearer ${token}`) return send(401, { error: "unauthorized" });
    const [name, a, b] = parts;
    if (req.method === "GET" && parts.length === 1) return docs.has(name) ? send(200, docs.get(name)) : send(404, { error: "not found" });
    if (req.method === "GET" && a === "-") { const f = files.get(b); if (!f) return send(404); res.writeHead(200); return res.end(f); }
    if (req.method === "PUT" && parts.length === 1) {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const [version, manifest] = Object.entries<any>(body.versions)[0];
      const doc = docs.get(name) ?? { name, versions: {}, "dist-tags": {}, _rev: "1-x" };
      for (const [file, att] of Object.entries<any>(body._attachments)) { files.set(file, Buffer.from(att.data, "base64")); manifest.dist.tarball = `${address}/${name}/-/${file}`; }
      doc.versions[version] = manifest; Object.assign(doc["dist-tags"], body["dist-tags"]); docs.set(name, doc);
      return send(201, { ok: true });
    }
    return send(404, { error: "unhandled" });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  address = `http://127.0.0.1:${(server.address() as any).port}`;
  return { url: address, docs, close: () => new Promise(resolve => server.close(resolve)) };
}

function makeRepo(root: string, name: string) {
  const dir = join(root, name);
  const all = { "package.json": JSON.stringify({ name, version: "1.0.0", type: "module", scripts: { test: "node --test" } }), "src/index.js": "export const v = 1;\n" };
  for (const [file, content] of Object.entries(all)) { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), content); }
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t.test", ...args]);
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-q", "-m", "init");
  return dir;
}

async function deliverOnce(p: Platform, call: Awaited<ReturnType<typeof securedApp>>["call"], root: string, name: string, registry: string) {
  const repo = await p.registerRepository(makeRepo(root, name), name, {});
  await p.inspectRepository(repo.id);
  const ini = await p.createInitiative(`Ship ${name}`, "Release a new version", [repo.id], "feature");
  const plan = await p.planInitiative(ini.id);
  const w = plan.packages[0];
  w.spec.scope = { writable: ["src/index.js"], protected: [] };
  // a variable nobody sets: only the environment's secret can authorise this publish
  await p.setPublishing(plan.id, w.metadata.id, { registry, tokenEnv: "DEVSTUDIO_UNSET_SECRET_TEST_TOKEN" });
  w.spec.execution.preferredHarness = "fixture"; w.spec.execution.fallbackHarnesses = ["fixture"];
  w.spec.execution.fixture = { edits: [{ path: "package.json", content: JSON.stringify({ name, version: "1.0.1", type: "module", scripts: { test: "node --test" } }) },
    { path: "src/index.js", content: "export const v = 2;\n" }] };
  await call("GET", `/api/plans/${plan.id}/packages/${w.metadata.id}/publishing`);
  p.approvePlan(plan.id);
  const ex = await p.engine.dispatch(plan.id, w.metadata.id, { network: "approved-registry" });
  await waitFor(() => !["Running", "Provisioning", "Requested", "Checkpointing", "Verifying"].includes(p.store.state.executions[ex.executionId].state), 120_000);
  assert.equal(p.store.state.executions[ex.executionId].state, "Succeeded", p.store.state.executions[ex.executionId].error);
  const enqueued = await call("POST", "/api/integration/enqueue", { initiativeId: ini.id });
  assert.equal(enqueued.statusCode, 200, enqueued.body);
  const batches = () => Object.values(p.store.state.batches).filter(b => b.initiativeId === ini.id);
  await waitFor(() => batches().length > 0 && batches().every(b => ["published", "failed", "conflict", "rolled-back"].includes(b.state) ||
    b.state === "validated" && b.steps.some(step => step.step === "publish" && !step.ok)), 120_000)
    .catch(e => { throw new Error(`${e.message}: ${JSON.stringify(batches().map(b => ({ state: b.state, steps: b.steps })))} ${JSON.stringify(Object.values(p.store.state.deliveryGroups).filter(g => g.initiativeId === ini.id))}`); });
  for (const url of [`/api/initiatives/${ini.id}/summary`, `/api/initiatives/${ini.id}/delivery`, `/api/executions/${ex.executionId}`, "/api/integration/batches", "/api/deliveries", `/api/events?initiativeId=${ini.id}`]) await call("GET", url);
  return { ex: p.store.state.executions[ex.executionId], batch: batches()[0], initiativeId: ini.id };
}

test("delivery publishes with the environment's token at the point of use, and the value reaches no event, artifact, brief or response", { timeout: 300_000 }, async () => {
  const right = sentinel("registry"), wrong = sentinel("wrong");
  const registry = await startRegistry(right);
  const dataDir = join(DATA, "publish");
  // a stand-in planner that keeps every prompt it is sent, for the prompt trial below
  const sentToPlanner: string[] = [];
  const planProposer: PlanProposer = { propose: async (input: PlanProposerInput) => { sentToPlanner.push(input.prompt);
    return { raw: JSON.stringify({ rationale: "one step", packages: [{ id: "WP-01", title: "Ship", objective: "Ship it.", writable: ["src/index.js"], dependsOn: [] }] }), via: "fixture-proposer" }; } };
  const p = await createPlatform({ dataDir, reconcile: false, secretsKeyFile: keyFile(), planProposer });
  const { app, call, responses } = await securedApp(p, "unused-runner");
  const repos = mkdtempSync(join(DATA, "publish-repos-"));
  try {
    assert.equal((await call("PUT", "/api/settings/environments/workstation", { name: "Workstation", runtime: "native" })).statusCode, 200);

    // error path first: the environment holds a token the registry refuses
    assert.equal((await call("PUT", "/api/settings/environments/workstation/secrets/registry-token", { value: wrong })).statusCode, 200);
    const refused = await deliverOnce(p, call, repos, "refused-pkg", registry.url);
    assert.equal(refused.ex.placement?.environmentId, "workstation", "the attempt records where it ran");
    assert.notEqual(refused.batch.state, "published", "the registry refused the wrong token");
    assert.ok(refused.batch.steps.some(step => step.step === "publish" && !step.ok), "the failed publish is recorded (without the value)");
    assert.equal(registry.docs.has("refused-pkg"), false);

    // replace it: the next delivery publishes with it, and says whose token it used
    assert.equal((await call("PUT", "/api/settings/environments/workstation/secrets/registry-token", { value: right })).statusCode, 200);
    const shipped = await deliverOnce(p, call, repos, "shipped-pkg", registry.url);
    assert.equal(shipped.batch.state, "published", JSON.stringify(shipped.batch.steps));
    assert.ok(registry.docs.get("shipped-pkg")?.versions["1.0.1"], "published with the environment's token");
    assert.match(shipped.batch.steps.filter(s => s.step === "publish").at(-1)?.detail ?? "", /with the environment workstation secret/);
    const record = Object.values(p.store.state.deliveries).find(d => d.batchId === shipped.batch.id)!;
    assert.deepEqual(record.package?.credentialScope, { environmentId: "workstation", runnerId: p.local.runnerId }, "the scope (never the value) is kept for the undo");
    const brief = readFileSync(join(dataDir, "workspaces", shipped.ex.workspaceId!, ".devstudio", "TASK.md"), "utf8");
    assert.ok(brief.length > 0);

    // Settings → Prompts: rendering the brief of a run whose environment holds a token, rendering the planning prompt for its
    // task, and a planning trial. The response hook would hide a leak, so the bodies must not even carry the "[secret]" marker,
    // and what the planner itself was sent (which no hook touches) must not carry the value.
    const prompted: string[] = [];
    for (const [url, payload] of [
      ["/api/prompts/dispatch.task-brief/render", { executionId: shipped.ex.executionId }],
      ["/api/prompts/dispatch.task-brief/render", { executionId: refused.ex.executionId }],
      ["/api/prompts/planning.decompose/render", { initiativeId: shipped.initiativeId }],
      ["/api/prompts/planning.decompose/trial", { initiativeId: shipped.initiativeId }],
      ["/api/prompts/dispatch.task-brief/render", { executionId: "EX-missing" }],
    ] as const) {
      const res = await call("POST", url, payload);
      prompted.push(res.body);
      if (!payload.executionId?.startsWith("EX-missing")) assert.equal(res.statusCode, 200, `${url}: ${res.body}`);
    }
    assert.ok(sentToPlanner.length > 0, "the trial reached the planner");
    assert.ok(JSON.parse(prompted[0]).text.length > 0, "the brief rendered");
    for (const body of prompted) assert.equal(body.includes("[secret]"), false, "no render or trial ever held a value to scrub");

    for (const value of [right, wrong]) {
      assert.deepEqual(responses.filter(body => body.includes(value)), [], "no API response carries a value");
      assert.deepEqual(filesContaining(dataDir, value), [], "no state, ledger, artifact, context bundle, brief or workspace file holds a value");
      assert.deepEqual(filesContaining(repos, value), [], "nor the repositories");
    }
    assert.equal(JSON.stringify(p.ledger.query({})).includes(right), false);
    for (const value of [right, wrong]) assert.equal(sentToPlanner.some(prompt => prompt.includes(value)), false, "nor what the planner was sent");
  } finally { await registry.close(); await app.close(); }
});

// ───────── point of use on a remote runner: the job carries the runner's own secrets, scrubbed on the way back ─────────

test("a remote runner's check command carries only its own secrets, which it uses for that command and scrubs from the output; other commands carry none", { timeout: 60_000 }, async () => {
  const value = sentinel("runner-job");
  const jobs = new RunnerJobs();
  const asked: unknown[] = [];
  const adapter = new PullRuntimeAdapter(jobs, new ArtifactStore(mkdtempSync(join(DATA, "cas-"))), (where): Record<string, string> => { asked.push(where); return where.runnerId === "builder-07" ? { NPM_TOKEN: value } : {}; });
  const source = mkdtempSync(join(DATA, "runner-src-"));
  writeFileSync(join(source, "README.md"), "fixture\n");
  execFileSync("git", ["-C", source, "init", "-q"]); execFileSync("git", ["-C", source, "add", "-A"]);
  execFileSync("git", ["-C", source, "-c", "user.name=t", "-c", "user.email=t@t.test", "commit", "-qm", "init"]);
  const worker = new RunnerWorker("builder-07", "native");
  // a minimal claim loop standing in for the daemon's poller
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      jobs.claim("builder-07");
      const { job } = jobs.claim("builder-07", jobs.epoch);
      if (!job) { await new Promise(r => setTimeout(r, 20)); continue; }
      if (job.operation === "command") asked.push({ sent: job.input.secrets });
      let result; try { result = { ok: true as const, value: await worker.execute(job) }; } catch (e: any) { result = { ok: false as const, error: e.message }; }
      jobs.complete("builder-07", job.id, jobs.epoch, result);
    }
  })();
  try {
    const plan = { id: "remote-native", runtime: "native", runnerId: "builder-07", poolId: "build-farm", environmentDigest: "d", imageKey: "-", dependencyCacheKey: "-",
      cacheStatus: "not-applicable", reuseStrategy: "native-toolchain", resources: { cpu: 1, memoryGB: 1, diskGB: 1, profile: "standard-implementation" }, candidates: [], artifacts: [],
      estimatedProvisioningSeconds: 1 } as unknown as PhysicalRuntimePlan;
    const runtime = await adapter.provision(plan, source);
    await adapter.enforce(runtime, { network: "restricted", allowPaths: [source], denyPaths: [], privileged: false, cpu: 1, memoryGB: 1 });
    const result = await runtime.runCommand!('test -n "$NPM_TOKEN" && echo "token is $NPM_TOKEN" && echo "$NPM_TOKEN" >&2', 20_000, { purpose: "check" });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), "token is [secret]", "the command saw the value; the output does not carry it");
    assert.equal(result.stderr.trim(), "[secret]");
    assert.deepEqual(asked, [{ runnerId: "builder-07", poolId: "build-farm" }, { sent: { NPM_TOKEN: value } }], "looked up when the command is sent, for this runner only");
    const plain = await runtime.runCommand!('env | grep -c NPM_TOKEN || true', 20_000);
    assert.equal(plain.stdout.trim(), "0", "a command that is not a check (setup, a probe, the agent) gets no secrets");
    assert.deepEqual(asked.at(-1), { sent: undefined }, "and the job does not carry them");
    const again = await runtime.runCommand!('env | grep -c NPM_TOKEN || true', 20_000, { purpose: "check" });
    assert.equal(again.stdout.trim(), "1", "each check gets it afresh; nothing is kept between commands");
    await adapter.release(runtime);
    assert.deepEqual(filesContaining(source, value), [], "nothing was written into the workspace");
    await assert.rejects(worker.execute({ id: "x", runtimeId: "RJOB-X", operation: "command", input: { command: "true", timeoutMs: 1000, secrets: { "bad name": value } }, deadline: Date.now() + 5000 } as any),
      (e: Error) => !e.message.includes(value));
  } finally { stop = true; await loop; await worker.close(); }
});

// ───────── end to end: a kind that opts in reaches the runner's checks only, and nothing it leaves behind holds the value ─────────

test("an opted-in secret kind reaches only the step's check on its own runner, never the agent's jobs, and is scrubbed from all evidence", { timeout: 90_000 }, async () => {
  const value = sentinel("install"), registryValue = sentinel("registry-runner");
  const dataDir = join(DATA, "opt-in");
  const p = await createPlatform({ dataDir, reconcile: false, secretsKeyFile: keyFile(), secretKinds: { ...SECRET_NAMES,
    "test-install-token": { label: "Test install token", use: "Test only: read by a step's check", reach: "runner-checks", runnerEnv: "TEST_INSTALL_TOKEN" } } });
  const runnerId = "opt-in-runner";
  const token = `synthetic_runner_token_for_loopback_only_${runnerId}`;
  const api = Fastify();
  installAccess(api, parseCredentials([{ id: runnerId, role: "runner", runnerId, token }]));
  await registerRoutes(api, p);
  const address = await api.listen({ host: "127.0.0.1", port: 0 });
  const child = spawn(process.execPath, ["--import", "tsx", "apps/runner-daemon/src/daemon.ts", "--api", address + "/api", "--id", runnerId, "--jobs", "--runtime", "native"],
    { cwd: ROOT, env: { PATH: process.env.PATH, HOME: process.env.HOME, DEVSTUDIO_TOKEN: token }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", d => { output += d.toString(); }); child.stderr.on("data", d => { output += d.toString(); });
  const exit = once(child, "exit");
  // every job the controller sends, with what it carried
  const sent: { operation: string; input: any }[] = [];
  const call = p.remoteJobs.call.bind(p.remoteJobs);
  (p.remoteJobs as any).call = (runner: string, runtimeId: string, operation: string, input: any, ...rest: any[]) => {
    sent.push({ operation, input }); return (call as any)(runner, runtimeId, operation, input, ...rest);
  };
  try {
    await waitFor(() => p.remoteJobs.available(runnerId) || child.exitCode !== null, 12_000, 50);
    assert.equal(p.remoteJobs.available(runnerId), true, output);
    const alice = { id: "alice", role: "admin" };
    p.environments.setSecret("runner", runnerId, "test-install-token", value, alice);
    p.environments.setSecret("runner", runnerId, "registry-token", registryValue, alice);

    const source = join(DATA, "opt-in-src");
    mkdirSync(source);
    execFileSync("git", ["-C", source, "init", "-q", "-b", "main"]);
    const repo = await p.registerRepository(source);
    const check = 'test -n "$TEST_INSTALL_TOKEN" && echo "install token: $TEST_INSTALL_TOKEN" && test "$(node app.cjs)" = hello';
    const ini = await p.createInitiative("Create a greeting CLI", "Print a greeting", [repo.id], "bootstrap", { test: check });
    const plan = await p.planInitiative(ini.id);
    const wp = plan.packages[0];
    wp.spec.execution.fixture = { edits: [{ path: "app.cjs", content: "console.log('hello');\n" }] };
    wp.spec.execution.maxAttempts = 1;
    p.approvePlan(plan.id);
    const ex = await p.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture", runnerId });
    await waitFor(() => ["Succeeded", "Failed"].includes(p.store.state.executions[ex.executionId].state), 45_000, 50);
    assert.equal(p.store.state.executions[ex.executionId].state, "Succeeded", (p.store.state.executions[ex.executionId].error ?? "") + output);

    const carrying = sent.filter(j => j.input?.secrets && Object.keys(j.input.secrets).length);
    assert.ok(carrying.length > 0, "the check needed the value and got it, so the step passed");
    for (const job of carrying) {
      assert.equal(job.operation, "command");
      assert.equal(job.input.command, check, "only the step's own check carries secrets");
      assert.deepEqual(job.input.secrets, { TEST_INSTALL_TOKEN: value }, "only the opted-in kind; the registry token stays on the controller");
    }
    assert.ok(sent.some(j => j.operation !== "command"), "the step's other jobs (provision, launch, …) were sent too, without secrets");
    assert.equal(JSON.stringify(sent).includes(registryValue), false, "the registry token never went to the runner");

    assert.ok(filesContaining(dataDir, "install token: [secret]").length > 0 || JSON.stringify(p.ledger.query({})).includes("install token: [secret]"),
      "the check's output was kept, scrubbed");
    for (const v of [value, registryValue]) {
      assert.equal(JSON.stringify(p.ledger.query({})).includes(v), false, "no event holds a value");
      assert.deepEqual(filesContaining(dataDir, v), [], "no evidence, artifact, state file or workspace file holds a value");
      assert.deepEqual(filesContaining(source, v), [], "nor the repository");
      assert.equal(output.includes(v), false, "nor the runner's own log");
    }
  } finally { child.kill("SIGTERM"); await exit; await api.close(); }
});
