import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { before, test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { build } from "vite";
import { openProfile, type DesktopHost, type LocalProfile, type LocalSession } from "../packages/desktop-host/startup.ts";

const root = resolve(import.meta.dirname, "..");
const desktop = join(root, "apps/control-plane/src/desktop.ts");
const cli = join(root, "apps/control-plane/src/cli.ts");
const exec = promisify(execFile);
const require = createRequire(import.meta.url);

before(async () => {
  if (!existsSync(join(root, "apps/studio-web/dist/index.html"))) {
    await build({ configFile: join(root, "apps/studio-web/vite.config.ts"), logLevel: "silent" });
  }
});

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "studio desktop "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function launch(t: TestContext, dir: string, port = 0, authFile = "") {
  const child = spawn(process.execPath, ["--import", "tsx", desktop, "local", "--data-dir", dir, "--port", String(port)], {
    cwd: root, env: { ...process.env, DEVSTUDIO_AUTH_FILE: authFile, DEVSTUDIO_CLOUD_STORE_FILE: join(dir, "absent-hosted-config"), DEVSTUDIO_DATA: join(dir, "unused-default") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.on("data", data => { stderr += data; });
  const lines = createInterface({ input: child.stdout });
  const ready = new Promise<LocalSession>((ok, fail) => {
    lines.once("line", line => { try { ok(JSON.parse(line)); } catch (e) { fail(e); } });
    child.once("error", fail);
    child.once("close", (code, signal) => fail(new Error(stderr || `backend exited: ${code ?? signal}`)));
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  return { ready, exited, child };
}

async function cliCall(api: string, ...args: string[]) {
  const { stdout } = await exec(process.execPath, ["--import", "tsx", cli, ...args, "--json"], {
    cwd: root, env: { ...process.env, DEVSTUDIO_API: api, DEVSTUDIO_TOKEN: "" }, timeout: 30_000,
  });
  return JSON.parse(stdout);
}

test("local host contract and hosted selection use independent paths", async () => {
  const profile = { mode: "local" as const, dataDir: "/backend/profile", port: 0 };
  const launches: LocalProfile[] = [];
  const local: LocalSession = {
    mode: "local", ownership: "attached", origin: "http://127.0.0.1:8001", api: "http://127.0.0.1:8001/api",
    ready: { version: 1, instanceId: "fake", status: "ready", access: "loopback", backend: { os: "linux", arch: "amd64" },
      capabilities: { web: true, native: true, docker: false, harnesses: ["fixture"] } },
  };
  const host: DesktopHost = {
    async startOrAttach(input) { launches.push(input); return local; },
    async resolveRepositoryPath(path) { return path; },
    async credentialReference() { return undefined; },
  };
  assert.deepEqual(await openProfile(profile, host), local);
  assert.deepEqual(await openProfile({ mode: "hosted", origin: "https://studio.example.test/" }, host),
    { mode: "hosted", origin: "https://studio.example.test", api: "https://studio.example.test/api" });
  for (const origin of ["file:///etc", "https://u:p@studio.example.test", "http://studio.example.test", "https://studio.example.test/?code=123"]) {
    await assert.rejects(openProfile({ mode: "hosted", origin }, host));
  }
  assert.deepEqual(launches, [profile]);
});

test("concurrent local launches share one controller, CLI state survives stop and crash", { timeout: 100_000 }, async t => {
  const dir = workspace(t);
  const attempts = [launch(t, dir), launch(t, dir)];
  const sessions = await Promise.all(attempts.map(a => a.ready));
  assert.deepEqual(sessions.map(s => s.ownership).sort(), ["attached", "started"]);
  const owner = attempts[sessions.findIndex(s => s.ownership === "started")];
  const attached = attempts[sessions.findIndex(s => s.ownership === "attached")];
  assert.equal((await attached.exited)[0], 0);
  const [first, second] = sessions;
  assert.equal(first.origin, second.origin);
  assert.deepEqual(first.ready, second.ready);
  assert.deepEqual(await cliCall(first.api, "startup"), first.ready);
  assert.deepEqual(Object.keys(first.ready.capabilities).sort(), ["docker", "harnesses", "native", "web"]);
  const repoPath = join(dir, "my repo"); mkdirSync(repoPath);
  const registered = await cliCall(first.api, "register", repoPath);
  const foreignHeaders: HeadersInit[] = [{ origin: "https://elsewhere.test" }, { "sec-fetch-site": "cross-site" }];
  for (const headers of foreignHeaders) {
    assert.equal((await fetch(first.api + "/demo/bootstrap", { method: "POST", headers })).status, 403);
  }
  assert.equal((await cliCall(first.api, "repos")).length, 1);
  owner.child.kill("SIGTERM");
  assert.equal((await owner.exited)[0], 0);
  const restarted = launch(t, dir);
  const next = await restarted.ready;
  assert.equal(next.ownership, "started");
  assert.notEqual(next.ready.instanceId, first.ready.instanceId);
  assert.equal((await cliCall(next.api, "repos"))[0].id, registered.id);
  restarted.child.kill("SIGKILL");
  await restarted.exited;
  const recovered = await launch(t, dir).ready;
  assert.equal(recovered.ownership, "started");
  assert.notEqual(recovered.ready.instanceId, next.ready.instanceId);
  assert.equal(existsSync(join(dir, "unused-default")), false);
});

test("an unrelated listener is preserved and failed startup can be retried", { timeout: 50_000 }, async t => {
  const dir = workspace(t);
  const foreign = createServer((_req, res) => res.end("other service"));
  foreign.listen(0, "127.0.0.1");
  await once(foreign, "listening");
  t.after(() => { foreign.close(); });
  const address = foreign.address();
  assert.ok(address && typeof address !== "string");
  await assert.rejects(launch(t, dir, address.port).ready, /Port .* in use.*another port/);
  assert.equal(await (await fetch(`http://127.0.0.1:${address.port}`)).text(), "other service");
  assert.equal(existsSync(join(dir, "operational.json")), false);
  assert.equal((await launch(t, dir).ready).ownership, "started");
});

test("an authenticated local controller can be attached without exposing credentials", { timeout: 40_000 }, async t => {
  const dir = workspace(t);
  const authFile = join(dir, "identities.json");
  const token = "test-desktop-viewer-credential-123456789";
  writeFileSync(authFile, JSON.stringify([{ id: "reader", role: "viewer", token }]));
  const owner = await launch(t, dir, 0, authFile).ready;
  const attachment = await launch(t, dir, 0, authFile).ready;
  assert.equal(attachment.ownership, "attached");
  assert.equal(attachment.ready.access, "authenticated");
  assert.equal(attachment.ready.instanceId, owner.ready.instanceId);
  assert.equal(JSON.stringify(attachment).includes(token), false);
  assert.equal((await fetch(owner.api + "/startup")).status, 401);
  const result = await exec(process.execPath, ["--import", "tsx", cli, "startup", "--json"], {
    cwd: root, env: { ...process.env, DEVSTUDIO_API: owner.api, DEVSTUDIO_TOKEN: token },
  });
  assert.deepEqual(JSON.parse(result.stdout), owner.ready);
});

test("the launched Studio web UI and CLI operate on the same profile", { timeout: 100_000 }, async t => {
  let playwright: any;
  try { playwright = require("playwright"); }
  catch { return t.skip("install Playwright or set NODE_PATH to its node_modules directory"); }
  const browser = await playwright.chromium.launch();
  t.after(() => browser.close());
  const dir = workspace(t);
  const { origin, api } = await launch(t, dir).ready;
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e: Error) => errors.push(e.message));
  await page.goto(origin);
  await page.getByRole("heading", { name: "Work", exact: true }).waitFor();
  await page.getByText("Developer", { exact: true }).click();
  await page.getByRole("button", { name: "Load conformance fixtures" }).click();
  await page.getByRole("checkbox", { name: /node-service/ }).waitFor();
  assert.ok((await cliCall(api, "repos")).some((r: { name: string }) => r.name === "node-service"));
  const repoPath = join(dir, "cli-to-browser");
  mkdirSync(repoPath);
  await cliCall(api, "register", repoPath);
  await page.reload();
  await page.getByRole("checkbox", { name: /cli-to-browser/ }).waitFor();
  assert.deepEqual(errors, []);
});
