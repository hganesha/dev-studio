import "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { ComponentRegistry } from "../packages/environment-factory/component-registry.ts";
import { EnvironmentFactory } from "../packages/environment-factory/index.ts";
import { declaredRunners } from "../packages/environment-factory/runner-registry.ts";
import { loadPolicy } from "../packages/policy-engine/policy.ts";

const registry = new ComponentRegistry();
const base = declaredRunners().find(r => r.platform.os === "linux")!;
const runner = (id: string, runtimes: string[], networkProfiles: string[], over: object = {}): any =>
  ({ ...base, runnerId: id, runtimes, networkProfiles, declaredOnly: false, status: "ready", ...over });
const factoryFor = (runners: any[], policy = loadPolicy()) => new EnvironmentFactory(registry, policy, () => runners);
const nearMiss = (runnerId: string) => ({ runnerId, eligible: false, rejections: ["network profile 'restricted' unsupported"] });

test("a machine that cannot enforce the default network gets an explicit, honest offer", () => {
  const native = runner("local-vm", ["native"], ["approved-registry", "approved-model-endpoints"]);
  const readiness = factoryFor([native]).networkReadiness();
  assert.equal(readiness.profile, "restricted");
  assert.equal(readiness.enforceable, false);
  assert.equal(readiness.remedy?.network, "approved-registry");
  assert.equal(readiness.remedy?.runnerId, "local-vm");
  assert.match(readiness.remedy!.plainText, /can't enforce/, "the prompt must say the limit is not enforced, not that access is merely 'registry only'");
});

test("no offer is made when the default network can already be enforced", () => {
  const docker = runner("docker-1", ["docker"], ["restricted", "approved-registry"]);
  assert.deepEqual(factoryFor([docker]).networkReadiness(), { profile: "restricted", enforceable: true });
  // declared (not live) pool members never count as enforcement
  const declared = runner("pool-1", ["docker"], ["restricted"], { declaredOnly: true });
  assert.equal(factoryFor([declared, runner("local-vm", ["native"], ["approved-registry"])]).networkReadiness().enforceable, false);
});

test("the offer respects policy: an alternative the policy forbids is never offered", () => {
  const strict = { ...loadPolicy(), allowedNetworkProfiles: ["restricted"] };
  assert.equal(factoryFor([runner("local-vm", ["native"], ["approved-registry"])], strict).networkReadiness().remedy, undefined);
});

test("only a runner blocked solely by the network profile qualifies", () => {
  const native = runner("local-vm", ["native"], ["approved-registry"]);
  const f: any = factoryFor([native]);
  assert.equal(f.networkRemedy([nearMiss("local-vm")], [native], "restricted")?.runnerId, "local-vm");
  const alsoBlocked = { runnerId: "local-vm", eligible: false, rejections: ["network profile 'restricted' unsupported", "native toolchain missing: runtime.java@21"] };
  assert.equal(f.networkRemedy([alsoBlocked], [native], "restricted"), undefined, "consenting would not make the run possible, so do not offer it");
  assert.equal(f.networkRemedy([{ ...nearMiss("local-vm"), eligible: true }], [native], "restricted"), undefined);
  assert.equal(f.networkRemedy([nearMiss("ghost")], [native], "restricted"), undefined, "unknown runner");
});
