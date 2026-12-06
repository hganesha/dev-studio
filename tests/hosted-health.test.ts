import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { DATA } from "./helpers.ts";
import { sample } from "../scripts/hosted-health.ts";

test("hosted health checks readiness, authentication, volume and backup without echoing failures", async () => {
  const token = "s".repeat(40);
  const options = { origin: "https://studio.example", volume: DATA, manifest: join(DATA, "manifest"),
    tokenFile: join(DATA, "token"), minFreeBytes: 1, maxAgeHours: 1 };
  writeFileSync(options.tokenFile, token, { mode: 0o600 });
  writeFileSync(options.manifest, JSON.stringify({ version: 1, profile: DATA, files: 1, digest: "a".repeat(64) }));
  const mock = async (_url: unknown, init?: RequestInit) => {
    assert.equal(init?.redirect, "error");
    const auth = new Headers(init?.headers).get("authorization");
    if (!auth) return new Response(null, { status: 401 });
    assert.equal(auth, "Bearer " + token);
    return Response.json({ access: "authenticated", status: "ready", capabilities: { native: false, docker: false, web: true } });
  };
  assert.deepEqual(await sample(options, mock), []);
  assert.deepEqual(await sample({ ...options, minFreeBytes: Number.MAX_SAFE_INTEGER }, mock, Date.now() + 7200000),
    ["low-disk-space", "backup-stale"]);
  assert.deepEqual(await sample(options, async () => { throw Error(token); }), ["controller-unavailable"]);
  assert.deepEqual(await sample(options, async () => Response.json({})), ["unexpected-anonymous-access-status", "invalid-controller-placement"]);
  await assert.rejects(sample({ ...options, origin: "http://studio.example" }, mock), /Invalid monitoring/);
});
