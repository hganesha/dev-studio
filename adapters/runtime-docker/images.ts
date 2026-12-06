import type { PhysicalRuntimePlan } from "../../packages/contracts/index.ts";
import { sha256 } from "../../packages/common/canonical.ts";
import { run } from "../../packages/common/fsutil.ts";
import { Builds, assertImage, buildRequest, digestPattern } from "../../packages/managed-runtime/builds.ts";
import type { BuildRequest, BuildStatus, ImageBuilder } from "../../packages/managed-runtime/contracts.ts";

type Command = typeof run;
const target = (r: BuildRequest) => r.platform.os + "/" + r.platform.architecture;

async function inspect(command: Command, ref: string, platform?: string) {
  const result = await command("docker", ["image", "inspect", "--format", "{{.Id}} {{.Os}}/{{.Architecture}}", ref]);
  if (result.code) return;
  const [id, actual] = result.stdout.trim().split(" ");
  if (platform && actual !== platform) throw new Error("Docker image platform differs from the approved target");
  if (!digestPattern.test(id)) throw new Error("cannot identify provisioned Docker image");
  return id;
}

/** Local reference implementation. No registry manifest exists until an image has been pushed. */
export class DockerBuilder implements ImageBuilder<string> {
  private jobs = new Map<string, { abort: AbortController; result: BuildStatus<string> }>();
  constructor(private command: Command = run) {}
  lookup(request: BuildRequest) {
    return inspect(this.command, request.localTag!, target(request));
  }
  async submit(request: BuildRequest) {
    const job = { abort: new AbortController(), result: { state: "pending" } as BuildStatus<string> };
    this.jobs.set(request.key, job);
    void (async () => {
      const built = await this.command("docker", ["build", "--platform", target(request), "-t", request.localTag!, "-"],
        { input: request.recipe, timeoutMs: 30 * 60_000, signal: job.abort.signal });
      if (built.code) throw new Error("image build failed: " + built.stderr.slice(-500));
      const image = await this.lookup(request);
      if (!image) throw new Error("cannot identify provisioned Docker image");
      job.result = { state: "succeeded", image };
    })().catch(error => { job.result = { state: "failed", reason: error.message }; });
    return request.key;
  }
  async status(id: string) {
    const job = this.jobs.get(id);
    if (!job) throw new Error("unknown local build");
    if (job.result.state !== "pending") this.jobs.delete(id);
    return job.result;
  }
  async cancel(id: string) {
    this.jobs.get(id)?.abort.abort();
    this.jobs.delete(id);
  }
}

const local = new Builds(new DockerBuilder(), undefined, 100);

export async function resolveDockerImage(plan: PhysicalRuntimePlan, locked?: string, command: Command = run,
  publicKey = process.env.DEVSTUDIO_IMAGE_PUBLIC_KEY) {
  const platform = plan.platform && plan.platform.os + "/" + plan.platform.architecture;
  if (locked && !digestPattern.test(locked)) throw new Error("invalid locked Docker image");
  if (plan.managedImage) {
    const image = plan.managedImage;
    const request = buildRequest(plan, plan.poolId);
    assertImage(image, request);
    if (!publicKey) throw new Error("image admission requires a worker verification key");
    const signed = await command("cosign", ["verify", "--key", publicKey, "--insecure-ignore-tlog=true",
      "-a", "recipe=" + request.recipeDigest, "-a", "environment=" + request.environmentDigest,
      "-a", "platform=" + target(request), image.reference], { timeoutMs: 90_000 });
    if (signed.code) throw new Error("managed image signature or build annotations did not verify");
    const pull = await command("docker", ["pull", "--platform", target(request), image.reference], { timeoutMs: 15 * 60_000 });
    if (pull.code) throw new Error("cannot pull approved managed image");
    const id = await inspect(command, image.reference, platform);
    if (!id || locked && id !== locked) throw new Error("managed Docker image differs from verified image");
    return id;
  }
  if (publicKey) throw new Error("managed worker requires a signed image by manifest digest");
  if (locked) {
    const image = await inspect(command, locked, platform);
    if (image !== locked) throw new Error("locked Docker image unavailable: " + locked);
    return image;
  }
  const localTag = "devstudio/env:" + plan.imageKey.slice(7, 19);
  // Early plans omitted the target. Preserve the executing daemon's native architecture in that case.
  const targetPlatform = plan.platform ?? { os: "linux", architecture: process.arch === "arm64" ? "arm64" : "amd64" };
  const recipe = plan.artifacts.find(a => a.kind === "dockerfile")?.content;
  if (!recipe) {
    const existing = await inspect(command, localTag, platform);
    if (!existing) throw new Error("Docker runtime plan has no image recipe");
    return existing;
  }
  return local.get({ key: sha256(localTag + "/" + targetPlatform.architecture), localTag, recipe,
    recipeDigest: "sha256:" + sha256(recipe), environmentDigest: plan.environmentDigest, platform: targetPlatform });
}
