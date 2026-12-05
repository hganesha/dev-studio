import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Fastify from "fastify";
import { ROOT } from "../packages/common/fsutil.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { packageKey } from "../packages/persistence/store.ts";
import { compositeCommand } from "../packages/workspace-manager/composite.ts";

// A shared workspace is built on the controller's machine. A step that needs one must say so plainly rather than run on a runner
// that cannot see the other repositories.

let counter = 0;
function makeRepo(name: string) {
  const dir = join(DATA, `rg-${++counter}`, name);
  const files = { "package.json": JSON.stringify({ name, type: "module", scripts: { test: "node --test" } }), "src/index.js": "export const v = 1;\n" };
  for (const [file, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), content); }
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t.test", ...args]);
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-q", "-m", "init");
  return dir;
}

test("a step across repositories is refused on a remote runner, with a plain reason, and nothing is started there", { timeout: 90_000 }, async () => {
  const studio = await createPlatform({ dataDir: DATA, reconcile: false });
  const runnerId = "guard-runner", token = `synthetic_runner_token_for_loopback_only_${runnerId}`;
  const api = Fastify();
  installAccess(api, parseCredentials([{ id: runnerId, role: "runner", runnerId, token }]));
  await registerRoutes(api, studio);
  const address = await api.listen({ host: "127.0.0.1", port: 0 });
  const child = spawn(process.execPath, ["--import", "tsx", "apps/runner-daemon/src/daemon.ts", "--api", address + "/api", "--id", runnerId, "--jobs", "--runtime", "native"],
    { cwd: ROOT, env: { PATH: process.env.PATH, HOME: process.env.HOME, DEVSTUDIO_TOKEN: token }, stdio: "ignore" });
  const exit = once(child, "exit");
  try {
    await waitFor(() => studio.remoteJobs.available(runnerId), 12_000, 50);
    const a = await studio.registerRepository(makeRepo("api"), "api", {});
    const b = await studio.registerRepository(makeRepo("web"), "web", {});
    await studio.inspectRepository(a.id); await studio.inspectRepository(b.id);
    const ini = await studio.createInitiative("Together", "Change api and web together", [a.id, b.id], "feature");
    const plan = await studio.planInitiative(ini.id);
    const [one, two] = plan.packages;
    one.spec.repositories = [{ ...one.spec.repositories[0], dir: "api" }, { ...two.spec.repositories[0], dir: "web" }];
    one.spec.scope = { writable: ["api/src/**", "web/src/**"], protected: [] };
    one.spec.verifyCommand = compositeCommand([{ dir: "api", command: "true" }, { dir: "web", command: "true" }]);
    plan.packages.splice(1, 1);
    studio.approvePlan(plan.id);
    const ex = await studio.engine.dispatch(plan.id, one.metadata.id, { harness: "fixture", runnerId });
    await waitFor(() => ["Failed", "Succeeded"].includes(studio.store.state.executions[ex.executionId].state), 60_000, 50);
    const done = studio.store.state.executions[ex.executionId];
    assert.equal(done.state, "Failed");
    assert.match(done.error ?? "", /can only run on this machine/);
    assert.match(done.blocked?.reasons[0] ?? "", /remote runner/);
    assert.equal(studio.store.state.packageStates[packageKey(plan.id, one.metadata.id)].state, "Blocked");
  } finally { child.kill("SIGTERM"); await exit; await api.close(); }
});
