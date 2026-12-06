import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CloudBuild, type CloudBuildConfig } from "../../adapters/cloud-gcp/build.ts";
import { GcePool, type GceConfig } from "../../adapters/cloud-gcp/pool.ts";
import { CodeBuildBuilder, type CodeBuildConfig } from "../../adapters/cloud-aws/build.ts";
import { AutoScalingPool, type AsgConfig } from "../../adapters/cloud-aws/pool.ts";
import { AcrBuilder, type AcrConfig } from "../../adapters/cloud-azure/build.ts";
import { AzureScaleSet, type VmssConfig } from "../../adapters/cloud-azure/pool.ts";
import type { ManagedImage, PhysicalRuntimePlan } from "../contracts/index.ts";
import { assertImage, Builds, buildRequest, pinnedImage } from "./builds.ts";
import type { ImageBuilder, PoolDriver, PoolPolicy } from "./contracts.ts";
import { WorkerPool, type PoolState } from "./pool.ts";

type ManagedConfig = { policy: PoolPolicy; pins: Record<string, string> } & (
  | { provider: "azure"; build: AcrConfig; pool: VmssConfig }
  | { provider: "gcp"; build: CloudBuildConfig; pool: GceConfig }
  | { provider: "aws"; build: CodeBuildConfig; pool: AsgConfig }
);

/** Replace the symbolic base and sidecar images with the deployment's approved mirror digests.
 * Only a generated single-stage toolchain recipe is accepted. ACR quick builds use a plain RUN. */
export function pinInputs(plan: PhysicalRuntimePlan, pins: Record<string, string>) {
  const pinned = (tag: string) => {
    const ref = pins[tag];
    if (!ref || !pinnedImage.test(ref)) throw new Error("missing approved mirror digest for " + tag);
    return ref;
  };
  const artifacts = plan.artifacts.map(a => {
    if (a.kind !== "dockerfile") return a;
    const bases = a.content.match(/^FROM .+$/gmi);
    if (bases?.length !== 1 || !/^FROM \S+ AS environment$/.test(bases[0])) throw new Error("managed build expects one certified base");
    const content = a.content.replace(/^# syntax=.*\n/, "").replace(/^FROM (\S+) AS environment$/m, (_, tag) => "FROM " + pinned(tag) + " AS environment")
      .replaceAll("RUN --mount=type=cache,target=/var/cache/apt ", "RUN ");
    return { ...a, content };
  });
  const serviceSpecs = plan.serviceSpecs?.map(s => ({ ...s, image: pinned(s.image) }));
  return { ...plan, artifacts, serviceSpecs };
}

export class ManagedRuntime extends WorkerPool {
  private builds: Builds<ManagedImage>;
  constructor(policy: PoolPolicy, driver: PoolDriver, state: PoolState, private pins: Record<string, string>,
    builder: ImageBuilder, journal: string) {
    super(policy, driver, state);
    this.builds = new Builds(builder, journal);
  }

  async prepare(plan: PhysicalRuntimePlan, workspaceId: string, signal: AbortSignal) {
    if (plan.runtime !== "docker" || plan.poolId !== this.policy.poolId || workspaceId !== this.policy.workspaceId ||
        plan.platform?.os !== this.policy.platform.os || plan.platform.architecture !== this.policy.platform.architecture) {
      throw new Error("managed image target is outside the approved worker pool");
    }
    const pinned = pinInputs(plan, this.pins);
    const request = buildRequest(pinned, workspaceId + "/" + plan.poolId);
    const image = await this.builds.get(request, signal);
    assertImage(image, request);
    return { ...pinned, managedImage: image };
  }
}

export function createManagedRuntime(dataDir: string, state: PoolState) {
  const file = process.env.DEVSTUDIO_MANAGED_CONFIG;
  if (!file) return;
  if (process.env.DEVSTUDIO_HOSTED !== "1" || !process.env.DEVSTUDIO_AUTH_FILE || !process.env.DEVSTUDIO_PUBLIC_ORIGIN?.startsWith("https://")) {
    throw new Error("managed deployment requires hosted mode, controller authentication and HTTPS");
  }
  const config: ManagedConfig = JSON.parse(readFileSync(file, "utf8"));
  if (!config.pins || !Object.keys(config.pins).length) throw new Error("missing managed image pins");
  if (config.provider === "gcp") {
    if (config.build.project !== config.pool.project || config.policy.platform.architecture !== "amd64" ||
        config.build.buildAccount === config.pool.workerAccount) throw Error("GCP needs separate same-project build and worker roles on Linux amd64");
    return new ManagedRuntime(config.policy, new GcePool(config.pool, process.env.DEVSTUDIO_PUBLIC_ORIGIN), state, config.pins,
      new CloudBuild(config.build), join(dataDir, "managed-builds", "gcp", config.build.project, config.build.region, config.build.repository));
  }
  if (config.provider === "aws") {
    if (config.build.account !== config.pool.account || config.build.region !== config.pool.region) throw new Error("AWS build and pool boundary mismatch");
    return new ManagedRuntime(config.policy, new AutoScalingPool(config.pool), state, config.pins,
      new CodeBuildBuilder(config.build), join(dataDir, "managed-builds", "aws", config.build.region, config.build.project));
  }
  if (config.provider !== "azure") throw new Error("unknown managed cloud provider");
  return new ManagedRuntime(config.policy, new AzureScaleSet(config.pool), state, config.pins,
    new AcrBuilder(config.build), join(dataDir, "managed-builds", config.build.registry));
}
