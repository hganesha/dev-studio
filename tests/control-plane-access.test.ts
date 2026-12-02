import { DATA } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import Fastify from "fastify";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { installAccess, loadAccessConfig, parseCredentials } from "../apps/control-plane/src/access.ts";

const token = (name: string) => createHash("sha256").update(`synthetic ${name}`).digest("hex");
const bearer = (name: string) => ({ authorization: `Bearer ${token(name)}` });
const identities = [
  ...["viewer", "operator", "approver", "admin"].map(role => ({ id: role, role, token: token(role) })),
  { id: "daemon", role: "runner", runnerId: "runner-one", token: token("daemon") },
];

test("shared control plane authenticates all routes and attributes protected mutations", async () => {
  assert.throws(() => loadAccessConfig("0.0.0.0", {}), /requires DEVSTUDIO_AUTH_FILE/);
  assert.equal(loadAccessConfig("127.0.0.1", {}), undefined);
  const p = await createPlatform({ dataDir: DATA });
  const repos = await p.bootstrapFixtures();
  const ini = await p.createInitiative("Approve plan", "Demo", [repos[0].id], "demo");
  const plan = await p.planInitiative(ini.id);
  const app = Fastify();
  const records: { actor: string; status: number }[] = [];
  installAccess(app, parseCredentials(identities, "https://studio.test"), entry => records.push({ actor: entry.identity.id, status: entry.status }));
  await registerRoutes(app, p);
  try {
    const overview = "/api/overview", approve = `/api/plans/${plan.id}/approve`;
    assert.equal((await app.inject(overview)).statusCode, 401);
    assert.equal((await app.inject({ url: "/api/events/stream" })).statusCode, 401);
    const basic = Buffer.from(`viewer:${token("viewer")}`).toString("base64");
    assert.equal((await app.inject({ url: overview, headers: { authorization: `Basic ${basic}` } })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: "/api/capacity/estimate", headers: bearer("viewer"), payload: { concurrency: 1 } })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: approve, headers: bearer("operator"), payload: { by: "spoofed" } })).statusCode, 403);
    assert.equal(plan.approved, false);
    assert.equal((await app.inject({ method: "POST", url: approve, headers: { ...bearer("approver"), origin: "https://other.test" }, payload: {} })).statusCode, 403);
    assert.equal((await app.inject({ method: "POST", url: approve, headers: bearer("approver"), payload: { by: "spoofed" } })).statusCode, 200);
    assert.equal(plan.approvedBy, "approver");
    assert.ok(records.some(record => record.actor === "approver" && record.status === 200));
    assert.equal((await app.inject({ method: "POST", url: "/api/repositories/register", headers: bearer("operator"), payload: { path: DATA } })).statusCode, 403);
    assert.equal((await app.inject({ url: overview, headers: bearer("daemon") })).statusCode, 403);
    const reg = {
      runnerId: "runner-one", platform: { os: "linux", architecture: "amd64" }, runtimes: ["docker"],
      capacity: { cpu: 1, memoryGB: 1, diskGB: 1 }, installedComponents: [], cachedImages: [],
      hardwareCapabilities: [], securityProfiles: ["standard"], networkProfiles: ["restricted"],
    };
    const send = (payload: unknown) => app.inject({ method: "POST", url: "/api/runners/register", headers: bearer("daemon"), payload: payload as any });
    assert.equal((await send({ ...reg, runnerId: "runner-two" })).statusCode, 403);
    assert.equal((await send({ ...reg, poolId: "local" })).statusCode, 400);
    assert.equal((await send({ ...reg, capacity: null })).statusCode, 400);
    assert.equal((await send(reg)).statusCode, 200);
    const beat = (id: string) => app.inject({ method: "POST", url: `/api/runners/${id}/heartbeat`, headers: bearer("daemon"), payload: {} });
    assert.equal((await beat("runner-two")).statusCode, 403);
    assert.equal((await beat("runner-one")).statusCode, 200);
  } finally {
    await app.close();
  }
});
