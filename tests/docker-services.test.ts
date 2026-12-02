import { DATA } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { ComponentRegistry } from "../packages/environment-factory/component-registry.ts";
import { DockerRuntimeAdapter } from "../adapters/runtime-docker/index.ts";
import { createTreeVerifier, runtimeCommand } from "../packages/verification-engine/runtime.ts";
import { checkedGit, run } from "../packages/common/fsutil.ts";
import type { EnvironmentRecord, PhysicalRuntimePlan, RuntimeHandle } from "../packages/contracts/index.ts";

test("Docker binds healthy disposable services and recreates their exact images for verification", {
  skip: process.env.DEVSTUDIO_TEST_DOCKER !== "1", timeout: 180_000,
}, async () => {
  const adapter = new DockerRuntimeAdapter(new ArtifactStore(DATA));
  assert.equal((await adapter.discover()).available, true);
  const registry = new ComponentRegistry();
  const recipe = registry.recipeFor(registry.get("database.postgresql")!, "16.6.0").service!;
  const redis = registry.recipeFor(registry.get("cache.redis")!, "7.4.1").service!;
  const baseImage = process.env.DEVSTUDIO_DOCKER_POSTGRES_IMAGE ?? recipe.image;
  assert.match(baseImage, /^(?!-)[a-zA-Z0-9_./:@-]+$/);
  const workspace = join(DATA, "source");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "value"), "approved");
  await checkedGit(workspace, "init", "-q");
  await checkedGit(workspace, "add", "value");
  await checkedGit(workspace, "-c", "user.name=docker-test", "-c", "user.email=docker-test@devstudio.local", "commit", "-qm", "fixture");
  const commit = await checkedGit(workspace, "rev-parse", "HEAD");
  const imageKey = "sha256:" + randomUUID().replaceAll("-", "");
  const tag = "devstudio/env:" + imageKey.slice(7, 19);
  const plan: PhysicalRuntimePlan = {
    id: "smoke", runtime: "docker", runnerId: "local-docker", poolId: "local", imageKey, dependencyCacheKey: "-", environmentDigest: "smoke",
    cacheStatus: "miss", reuseStrategy: "component-composition", candidates: [], estimatedProvisioningSeconds: 1,
    resources: { cpu: 1, memoryGB: 1, diskGB: 5, profile: "standard-implementation" },
    artifacts: [{ kind: "dockerfile", name: "Dockerfile", content: `FROM ${baseImage}\nENTRYPOINT []\n` }],
    serviceSpecs: [
      { ...recipe, image: baseImage, componentId: "database.postgresql" },
      { ...redis, componentId: "cache.redis" },
    ],
  };
  let runtime: RuntimeHandle | undefined;
  const sql = 'PGPASSWORD="$DEVSTUDIO_POSTGRESQL_PASSWORD" psql -h "$DEVSTUDIO_POSTGRESQL_HOST" -U "$DEVSTUDIO_POSTGRESQL_USER" -d "$DEVSTUDIO_POSTGRESQL_DATABASE" -Atc';
  try {
    runtime = await adapter.provision(plan, workspace);
    assert.deepEqual(runtime.bindings?.map(binding => [binding.name, binding.isolation]),
      [["database.postgresql", "per-attempt"], ["cache.redis", "per-attempt"]]);
    assert.match(runtime.serviceImageIds!["cache.redis"], /^sha256:/);
    assert.match(runtime.serviceImageIds!["database.postgresql"], /^sha256:/);
    const created = await runtimeCommand(runtime, `${sql} 'CREATE TABLE only_first_runtime (id int)'`);
    assert.equal(created.code, 0, created.stderr);
    const redisProbe = await runtimeCommand(runtime, `bash <<'REDIS_PROBE'
exec 3<>"/dev/tcp/$DEVSTUDIO_REDIS_HOST/$DEVSTUDIO_REDIS_PORT"
printf "AUTH %s\\r\\nPING\\r\\n" "$DEVSTUDIO_REDIS_PASSWORD" >&3
read -r ok <&3 && read -r pong <&3 && test "$ok" = $'+OK\\r' && test "$pong" = $'+PONG\\r'
REDIS_PROBE`);
    assert.equal(redisProbe.code, 0, redisProbe.stderr);
    const environment = {
      runtimeImageId: runtime.imageId, runtimeServiceImages: runtime.serviceImageIds,
      compiled: { physicalPlan: plan, lock: { environmentDigest: plan.environmentDigest }, logicalPlan: { security: { network: "restricted" } } },
    } as EnvironmentRecord;
    const runtimeId = runtime.runtimeId;
    await adapter.release(runtime);
    runtime = undefined;
    const verifier = createTreeVerifier({ docker: adapter }, id => id === "local-docker");
    const result = await verifier(workspace, commit, environment, `test "$(cat value)" = approved && ${sql} "SELECT to_regclass('only_first_runtime') IS NULL"`);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), "t");
    const leftover = await run("docker", ["ps", "-aq", "--filter", `label=org.devstudio.runtime=${runtimeId}`]);
    assert.equal(leftover.stdout.trim(), "");
    assert.notEqual((await run("docker", ["network", "inspect", `devstudio-${runtimeId}`])).code, 0);
  } finally {
    if (runtime) await adapter.release(runtime);
    await run("docker", ["image", "rm", tag]);
  }
});
