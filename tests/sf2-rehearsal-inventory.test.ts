import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { API_VERSION, type RehearsalInventory, type RehearsalInventoryRecord, type WorkPackage } from "../packages/contracts/index.ts";
import { changeVerifiers } from "../packages/verification-engine/comparison.ts";

const fixture = JSON.parse(readFileSync(new URL("../fixtures/sf2-rehearsal/expected-inventory.json", import.meta.url), "utf8")) as RehearsalInventory;
const verify = changeVerifiers.get("rehearsal@1")!;

function workPackage(expectedInventory?: string): WorkPackage {
  return {
    apiVersion: API_VERSION, kind: "WorkPackage", metadata: { id: "WP-01", initiativeId: "fixture", revision: 1 },
    spec: {
      title: "Reconcile fixture records", type: "implementation", repositories: [{ id: "sf2-fixture", baseline: "base" }],
      objective: "Check an independently pinned inventory.", workflow: "migration", output: "change",
      dependencies: [], scope: { writable: [], protected: [] }, skills: [], capabilities: [], acceptance: ["rehearsal@1"],
      execution: { preferredHarness: "fixture", fallbackHarnesses: [], maxAttempts: 1, timeoutMinutes: 1 },
      delivery: { strategy: "integration-queue", approvalRequired: true },
      checks: { prepare: "fixture seed", sourceProbe: "fixture source", probe: "fixture forward",
        targetProbe: "fixture target", recover: "fixture recover", expectedInventory },
    },
  };
}

type ProbeFrames = Record<"source" | "target" | "recovered", RehearsalInventoryRecord[]>;
function transcript(probes: ProbeFrames) {
  const frames = { seed: "", source: probes.source, forward: "", target: probes.target, recover: "", recovered: probes.recovered };
  return Object.entries(frames).map(([phase, records]) =>
    [phase, 0, records === "" ? "" : Buffer.from(JSON.stringify(records)).toString("base64"), ""].join("\t"),
  ).join("\n");
}

test("SF2 fixture rehearsal checks all three probes against the independent inventory", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sf2-rehearsal-test-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const artifacts = new ArtifactStore(dir);
  const ref = artifacts.putJson(fixture).uri;
  let mockCalls = 0;
  const check = (probes: ProbeFrames, expected?: string) => verify(workPackage(expected), {
    source: dir, baseline: "base", candidate: "fixture-candidate", artifacts,
    run: async (_commit, command) => {
      mockCalls++;
      assert.ok(command.includes("fixture forward"));
      assert.equal(command.includes(ref), false);
      return { code: 0, stdout: transcript(probes), stderr: "" };
    },
  });

  const complete = fixture.records;
  const passed = await check({ source: complete, target: [...complete].reverse(), recovered: complete }, ref);
  assert.equal(passed.passed, true, passed.detail);

  const missingRelease = complete.filter(record => record.kind !== "hosted-release");
  const allOmitted = { source: missingRelease, target: missingRelease, recovered: missingRelease };
  assert.equal((await check(allOmitted)).passed, true);
  const rejected = await check(allOmitted, ref);
  assert.equal(rejected.passed, false);
  assert.match(rejected.detail, /source missing "release-one".*target missing "release-one".*recovered missing "release-one"/);
  const evidence = artifacts.getJson<{ raw: { expectedInventory: string; inventory: {
    comparisons: { phase: string; missing: string[]; unexpected: string[]; changed: string[] }[];
  } } }>(rejected.evidence!.uri)!;
  assert.equal(evidence.raw.expectedInventory, ref);
  assert.deepEqual(evidence.raw.inventory.comparisons.map(({ phase, missing, unexpected, changed }) => ({ phase, missing, unexpected, changed })),
    ["source", "target", "recovered"].map(phase => ({ phase, missing: ["release-one"], unexpected: [], changed: [] })));

  const drifted = complete.map(record => record.id === "release-one" ? { ...record, revokedToken: "ok" } : record);
  assert.match((await check({ source: complete, target: drifted, recovered: complete }, ref)).detail, /target changed "release-one"/);
  assert.match((await check({ source: complete, target: complete, recovered: [...complete, { id: "unexpected" }] }, ref)).detail,
    /recovered unexpected "unexpected"/);
  assert.match((await check({ source: [...complete, complete[0]], target: complete, recovered: complete }, ref)).detail,
    /source probe has duplicate record id "asset-a"/);

  const before = mockCalls;
  const probe = { source: complete, target: complete, recovered: complete };
  assert.match((await check(probe, "artifact://sha256/" + "0".repeat(64))).detail, /inventory artifact is missing/);
  assert.match((await check(probe, artifacts.putJson({ ...fixture, records: [] }).uri)).detail, /at least one record/);
  assert.equal(mockCalls, before, "bad inventory fails before any phase can run");
});
