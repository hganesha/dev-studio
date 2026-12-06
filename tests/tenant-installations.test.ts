import { DATA, waitFor } from "./helpers.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { request } from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { loadInstallation, renderInstallations, type Tenant } from "../packages/hosting/tenant.ts";
import { ROOT, run } from "../packages/common/fsutil.ts";
import { ALICE, createGitHubFixture } from "./github-fixture.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { ImageIndex } from "../packages/environment-factory/image-materializer.ts";
import { SecretStore } from "../packages/persistence/secrets.ts";
import { tenantAdmission } from "../packages/persistence/workspace-limits.ts";
import type { OperationalState } from "../packages/persistence/store.ts";

const secret = () => randomBytes(32).toString("hex");
const script = ["--import", "tsx", "scripts/tenant-installations.ts"];
async function fleet() {
  const root = mkdtempSync(join(realpathSync(DATA), "fleet-"));
  const config = join(root, "config"), state = join(root, "state");
  mkdirSync(config); mkdirSync(state);
  const ports = await Promise.all(["alpha", "beta"].map(async (id, index) => {
    const server = createServer().listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    const t: Tenant = { id, host: id + ".studio.test", port, maxExecutions: index,
      github: { appId: 4242 + index, installationId: 77 + index, owner: id } };
    const dir = join(config, id), home = join(state, id);
    mkdirSync(dir, { mode: 0o700 }); mkdirSync(home, { mode: 0o700 });
    const record = join(dir, "controller.json"), key = join(dir, "secrets.key");
    const auth = join(dir, "identities.json");
    const grants = [{ id: "admin", role: "admin", token: secret() }, { id: "worker", role: "runner", token: secret(), runnerId: id + "-worker", poolId: id }];
    writeFileSync(key, randomBytes(32).toString("base64"), { mode: 0o600 });
    function save() { writeFileSync(auth, JSON.stringify(grants), { mode: 0o600 }); }
    save();
    return { t, record, key, auth, home, save, grants, server };
  }));
  for (const { server } of ports) server.close();
  const [a, b] = ports;
  const render = () => renderInstallations({ version: 1, tenants: [a.t, b.t] }, config, state);
  return { a, b, render, config, state };
}
type Site = Awaited<ReturnType<typeof fleet>>["a"];

test("fleet rendering rejects tenant aliases, shared keys, tokens, pools and GitHub grants", async () => {
  const { a, b, render, config, state } = await fleet();
  assert.throws(() => renderInstallations({ version: 1, tenants: [a.t, b.t] }, config, state, () => 0), /unprivileged service account/);
  const sites = render();
  assert.ok(sites.includes("https://" + a.t.host + " {") && sites.includes("reverse_proxy 127.0.0.1:" + b.t.port));
  assert.ok(!sites.includes(a.grants[0].token));
  for (const patch of [{ host: a.t.host }, { host: "*.test" }, { host: "evil.test\n}" }, { port: a.t.port }, { id: "../alpha" },
    { maxExecutions: -1 }, { github: a.t.github }, { upstream: "https://evil.test" }]) {
    const saved = { ...b.t };
    Object.assign(b.t, patch);
    assert.throws(render);
    for (const k of Object.keys(patch)) delete (b.t as any)[k];
    Object.assign(b.t, saved);
  }
  const before = b.grants[0].token;
  b.grants[0].token = a.grants[0].token;
  b.save();
  assert.throws(render, /Duplicate tenant credential/);
  assert.throws(() => loadInstallation(b.record), /credentials changed/);
  b.grants[0].token = before;
  b.grants[1].poolId = a.t.id;
  b.save();
  assert.throws(render, /tenant pool/);
  b.grants[1].poolId = b.t.id;
  b.save();
  writeFileSync(b.key, readFileSync(a.key));
  assert.throws(render, /Duplicate tenant encryption key/);
});

async function serve(t: TestContext, site: Site) {
  const child = spawn(process.execPath, [...script, "serve", site.record], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, DEVSTUDIO_POSTGRES_FILE: "/unused/foreign-database", DEVSTUDIO_GITHUB_TOKEN: secret() } });
  let log = "";
  child.stdout.on("data", d => { log += d; }); child.stderr.on("data", d => { log += d; });
  const closed = once(child, "exit");
  const stop = async () => {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
    await closed;
  };
  t.after(stop);
  await waitFor(() => log.includes("Serving " + site.t.host) || child.exitCode !== null, 30_000, 30);
  assert.equal(child.exitCode, null, log);
  return stop;
}

function call(site: Site, path: string, token: string, body?: object, headers: Record<string, string> = {}) {
  return new Promise<{ code: number; text: string }>((resolve, reject) => {
    const r = request({ hostname: "127.0.0.1", port: site.t.port, method: body ? "POST" : "GET", path,
      headers: { host: site.t.host, authorization: "Bearer " + token, "content-type": "application/json", ...headers } }, response => {
      let text = "";
      response.on("data", d => { text += d; }); response.on("end", () => resolve({ code: response.statusCode!, text }));
    });
    r.on("error", reject);
    r.end(body ? JSON.stringify(body) : undefined);
  });
}

test("two live hosted processes isolate reads, writes, workers and queues through revocation and one-tenant recovery", { timeout: 120_000 }, async t => {
  const { a, b, render } = await fleet();
  render();
  const [stopA] = await Promise.all([serve(t, a), serve(t, b)]);
  const adminA = a.grants[0].token, adminB = b.grants[0].token;
  const startup = "/api/startup", path = "/api/studio-workspaces";
  const bStartup = await call(b, startup, adminB);
  assert.equal(bStartup.code, 200, bStartup.text);
  assert.equal((await call(a, startup, adminB)).code, 401);
  assert.equal((await call(b, path, adminA, { id: "wrong", name: "Foreign write" })).code, 401);
  const misdirected: Record<string, string>[] = [{ host: b.t.host }, { "x-forwarded-host": b.t.host }, { "x-devstudio-tenant": "beta" }];
  for (const headers of misdirected) {
    assert.equal((await call(a, startup, adminA, undefined, headers)).code, 421);
  }
  assert.equal((await call(a, "/api/github/webhooks", adminA, {}, { host: b.t.host })).code, 421);
  assert.equal((await call(a, path, adminA, { id: "internal", name: "Alpha only" })).code, 201);
  assert.equal((await call(b, path, adminB, { id: "internal", name: "Beta only" })).code, 201);
  assert.doesNotMatch((await call(b, path, adminB)).text, /Alpha only|Foreign write/);
  const register = (site: Site, poolId: string) => call(site, "/api/runners/register", site.grants[1].token, {
    runnerId: site.grants[1].runnerId, poolId, platform: { os: "linux", architecture: "amd64" }, jobTransport: "pull-v1",
    runtimes: ["docker"], installedComponents: [], cachedImages: [], hardwareCapabilities: [], capacity: { cpu: 4, memoryGB: 8, diskGB: 50 },
    securityProfiles: ["standard"], networkProfiles: ["restricted"],
  });
  assert.equal((await register(a, b.t.id)).code, 403);
  const epochs = [];
  for (const site of [a, b]) {
    assert.equal((await register(site, site.t.id)).code, 200);
    const claim = await call(site, "/api/runners/" + site.grants[1].runnerId + "/jobs/claim", site.grants[1].token, {});
    assert.equal(claim.code, 200, claim.text);
    epochs.push(JSON.parse(claim.text).epoch);
  }
  assert.notEqual(epochs[0], epochs[1]);
  assert.equal((await call(a, "/api/runners/beta-worker/jobs/claim", a.grants[1].token, { epoch: epochs[1] })).code, 403);
  assert.equal((await call(b, "/api/runners/beta-worker/jobs/claim", a.grants[1].token, { epoch: epochs[1] })).code, 401);
  assert.doesNotMatch((await call(b, "/api/runners", adminB)).text, /alpha-worker/);
  await stopA();
  const profileA = join(a.home, "data"), profileB = join(b.home, "data");
  const owner = { kind: "connection" as const, id: "example" };
  const hook = secret();
  new SecretStore(profileA, a.key).set(owner, "github-webhook-secret", hook, "admin");
  assert.throws(() => new SecretStore(profileA, b.key).values(), /current secrets key/);
  assert.equal(new SecretStore(profileB, b.key).read(owner, "github-webhook-secret"), undefined);
  new ImageIndex(profileA).record("alpha-only", "sha256:fixture");
  assert.equal(new ImageIndex(profileB).has("alpha-only"), false);
  const operation = (site: Site, action: string, name: string) => run(process.execPath, [...script, action, site.record, name], { cwd: ROOT });
  const backup = await operation(a, "backup", "one");
  assert.equal(backup.code, 0, backup.stderr);
  renameSync(join(a.home, "data"), join(a.home, "offline"));
  const foreign = join(a.home, "backups", "foreign");
  cpSync(join(a.home, "backups", "one"), foreign, { recursive: true });
  chmodSync(join(foreign, "data"), 0o700);
  writeFileSync(join(foreign, "data", ".tenant-binding"), readFileSync(join(b.home, "data", ".tenant-binding")));
  assert.match((await operation(a, "restore", "foreign")).stderr, /another installation/);
  const restore = await operation(a, "restore", "one");
  assert.equal(restore.code, 0, restore.stderr);
  assert.equal(new SecretStore(profileA, a.key).read(owner, "github-webhook-secret"), hook);
  assert.equal(new ImageIndex(profileA).has("alpha-only"), true);
  const priorWorker = a.grants[1].token;
  a.grants[0].token = secret(); a.grants[1].token = secret(); a.save();
  render();
  await serve(t, a);
  assert.equal((await call(a, startup, adminA)).code, 401);
  assert.equal((await call(a, "/api/runners/alpha-worker/jobs/claim", priorWorker, {})).code, 401);
  assert.match((await call(a, path, a.grants[0].token)).text, /Alpha only/);
  assert.equal((await call(b, startup, adminB)).text, bStartup.text);
  assert.match((await call(b, path, adminB)).text, /Beta only/);
});

test("tenant quota counts every workspace, while another installation keeps its own budget", () => {
  const state = { executions: { first: { state: "Running" } } } as unknown as OperationalState;
  const isolated = { executions: {} } as OperationalState;
  assert.throws(tenantAdmission(1, state), /limit reached/);
  assert.doesNotThrow(tenantAdmission(1, isolated));
  assert.throws(tenantAdmission(0, isolated), /limit reached/);
});

test("the tenant pins GitHub App, organization and installation before importing an approved repository", async t => {
  const { a } = await fleet();
  const fx = await createGitHubFixture(join(a.home, "gh"));
  await fx.addRepo(101, "alpha", "widgets");
  fx.install(77, "alpha", [101]);
  fx.install(78, "beta", []);
  const studio = await createPlatform({ tenant: a.t, hosted: true, dataDir: join(a.home, "data"), secretsKeyFile: a.key,
    github: { fetcher: fx.fetcher, git: fx.git, now: () => fx.clock.now } });
  t.after(() => studio.stopHeartbeat());
  const app = { appId: fx.app.id, slug: fx.app.slug, privateKey: fx.key.pem };
  await assert.rejects(studio.github.register({ ...app, appId: 4243 }, ALICE), /tenant boundary/);
  await assert.rejects(studio.github.register({ ...app, host: "foreign.test" }, ALICE), /tenant boundary/);
  const connection = await studio.github.register(app, ALICE);
  await assert.rejects(studio.github.addInstallation(connection.id, 78, ALICE), /outside the tenant/);
  await studio.github.addInstallation(connection.id, 77, ALICE);
  const [binding] = await studio.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101] }, ALICE);
  assert.equal(binding.owner, "alpha");
  // Exercise the actual engine reservation gate, after the approved worker passed placement.
  const runnerId = "alpha-worker";
  studio.store.mutate(s => { s.runners[runnerId] = {
    ...studio.local, runnerId, poolId: "alpha", jobTransport: "pull-v1", platform: { os: "linux", architecture: "amd64" },
    status: "ready", runtimes: ["docker"], capacity: { cpu: 8, memoryGB: 16, diskGB: 50 },
    networkProfiles: ["restricted", "approved-registry"], securityProfiles: ["standard"],
  }; });
  studio.remoteJobs.claim(runnerId);
  const task = await studio.createInitiative("Isolated", "No budget", [binding.repositoryId], "feature", { test: "exit 0" });
  const plan = await studio.planInitiative(task.id);
  const wp = plan.packages[0];
  wp.spec.execution.preferredHarness = "fixture";
  studio.approvePlan(plan.id);
  await assert.rejects(studio.engine.dispatch(plan.id, wp.metadata.id), /Tenant concurrent execution limit reached/);
  assert.equal(Object.keys(studio.store.state.executions).length, 0);
});
