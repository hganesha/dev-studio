import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../packages/common/fsutil.ts";
import { assertImage, digestPattern } from "../../packages/managed-runtime/builds.ts";
import type { ManagedImage } from "../../packages/contracts/index.ts";
import type { BuildRequest, BuildStatus, ImageBuilder } from "../../packages/managed-runtime/contracts.ts";

export interface AcrConfig {
  registry: string;
  repository: string;
  publicKey: string;
  signingKey: string;
  builderConfigDir: string;
  agentPool?: string;
}
interface AcrRun {
  runId: string;
  status: string;
  createTime: string;
  finishTime: string;
  platform: { os: string; architecture: string };
  outputImages?: { registry: string; repository: string; tag: string; digest: string }[];
}

const platformName = (request: BuildRequest) => request.platform.os + "/" + request.platform.architecture;

/** ACR Tasks quick builds, issued by a separate Azure CLI profile. Only a fresh, journaled
 * provider result can be signed. Reusing an existing manifest always requires a valid signature. */
export class AcrBuilder implements ImageBuilder {
  private env: NodeJS.ProcessEnv;
  constructor(private cfg: AcrConfig, private command = run) {
    if (!/^[a-z0-9]{5,50}$/.test(cfg.registry) || !/^[a-z0-9][a-z0-9._/-]*$/.test(cfg.repository) ||
        !cfg.publicKey || !cfg.signingKey || !cfg.builderConfigDir || cfg.builderConfigDir === process.env.AZURE_CONFIG_DIR) {
      throw new Error("ACR requires a registry, repository, dedicated build profile and signing keys");
    }
    this.env = { ...process.env, AZURE_CONFIG_DIR: cfg.builderConfigDir };
  }
  private async acr<T>(args: string[]): Promise<T> {
    const r = await this.command("az", ["acr", ...args, "--registry", this.cfg.registry, "--only-show-errors", "-o", "json"],
      { timeoutMs: 120_000, env: this.env });
    if (r.code) throw new Error("ACR operation failed: " + args.slice(0, 2).join(" "));
    return JSON.parse(r.stdout.trim() || "null");
  }
  private async recent(request: BuildRequest) {
    const runs = await this.acr<AcrRun[]>(["task", "list-runs", "--image", this.cfg.repository + ":" + request.key, "--top", "1"]);
    return runs[0];
  }
  private async admit(run: AcrRun, request: BuildRequest, sign: boolean): Promise<ManagedImage> {
    const server = this.cfg.registry + ".azurecr.io";
    const output = run.outputImages?.find(o => o.tag === request.key && o.repository === this.cfg.repository && o.registry === server);
    const started = Date.parse(run.createTime), finished = Date.parse(run.finishTime);
    if (!output || !digestPattern.test(output.digest) || !Number.isFinite(finished - started) || finished < started ||
        run.platform?.os?.toLowerCase() !== request.platform.os || run.platform.architecture?.toLowerCase() !== request.platform.architecture) {
      throw new Error("ACR build output does not identify the requested platform manifest");
    }
    const name = this.cfg.repository + "@" + output.digest;
    const metadata = await this.acr<{ digest: string; mediaType: string; os: string; architecture: string }>(["manifest", "show-metadata", "-n", name]);
    if (metadata.digest !== output.digest || !["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"].includes(metadata.mediaType) ||
        metadata.os !== request.platform.os || metadata.architecture !== request.platform.architecture) {
      throw new Error("ACR manifest digest or platform mismatch");
    }
    const image: ManagedImage = { builder: "acr:" + this.cfg.registry, buildId: run.runId,
      reference: server + "/" + name, logRef: "acr://" + server + "/runs/" + run.runId,
      platform: request.platform, recipeDigest: request.recipeDigest, environmentDigest: request.environmentDigest,
      builtAt: run.finishTime, durationMs: finished - started };
    assertImage(image, request);
    const annotations = ["-a", "recipe=" + image.recipeDigest, "-a", "environment=" + image.environmentDigest,
      "-a", "platform=" + platformName(request), image.reference];
    const options = { env: this.env, timeoutMs: 120_000 };
    if (sign) {
      const signed = await this.command("cosign", ["sign", "--yes", "--tlog-upload=false", "--key", this.cfg.signingKey, ...annotations], options);
      if (signed.code) throw new Error("ACR image signing failed");
    }
    const verified = await this.command("cosign", ["verify", "--insecure-ignore-tlog=true", "--key", this.cfg.publicKey, ...annotations], options);
    if (verified.code) throw new Error("ACR signature or build annotation verification failed");
    return image;
  }
  async lookup(request: BuildRequest) {
    const run = await this.recent(request);
    if (run?.status === "Succeeded") return this.admit(run, request, false);
    if (run && ["Queued", "Running", "Started"].includes(run.status)) throw new Error("an ACR build is already pending for this recipe");
  }
  async submit(request: BuildRequest) {
    const dir = mkdtempSync(join(tmpdir(), "devstudio-acr-"));
    try {
      writeFileSync(join(dir, "Dockerfile"), request.recipe, { mode: 0o600 });
      const queued = await this.acr<AcrRun>(["build", "--no-wait", "--timeout", "1800", "--platform", platformName(request),
        "--image", this.cfg.repository + ":" + request.key, ...(this.cfg.agentPool ? ["--agent-pool", this.cfg.agentPool] : []), dir]);
      if (!queued?.runId) throw new Error("missing ACR run ID");
      return queued.runId;
    } catch {
      // A transport error after a successful submission must never cause an immediate second submission.
      const observed = await this.recent(request);
      if (observed && ["Queued", "Running", "Started", "Succeeded"].includes(observed.status)) {
        throw new Error("ACR submission reply lost. Reconcile run " + observed.runId + " before signing");
      }
      throw new Error("ACR submission failed. Check the run history before retrying");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  async status(id: string, request: BuildRequest): Promise<BuildStatus> {
    const run = await this.acr<AcrRun>(["task", "show-run", "--run-id", id]);
    if (run.runId !== id) throw new Error("unexpected ACR run ID");
    if (["Queued", "Running", "Started"].includes(run.status)) return { state: "pending" };
    if (run.status !== "Succeeded") return { state: "failed", reason: "ACR build " + id + " ended in " + run.status };
    return { state: "succeeded", image: await this.admit(run, request, true) };
  }
  async cancel(id: string) { await this.acr(["task", "cancel-run", "--run-id", id]); }
}
