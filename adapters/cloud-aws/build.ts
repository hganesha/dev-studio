import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ManagedImage } from "../../packages/contracts/index.ts";
import { run } from "../../packages/common/fsutil.ts";
import { assertImage, digestPattern } from "../../packages/managed-runtime/builds.ts";
import type { BuildRequest, BuildStatus, ImageBuilder } from "../../packages/managed-runtime/contracts.ts";

export interface CodeBuildConfig {
  region: string;
  account: string;
  project: string;
  recipeBucket: string;
  repository: string;
  publicKey: string;
  signingKey: string;
}
interface Build {
  id: string;
  projectName: string;
  startTime: string;
  endTime: string;
  logs: { deepLink: string };
  buildStatus: string;
  exportedEnvironmentVariables: { name: string; value: string }[];
}
interface Detail { imageTags: string[]; imageDigest: string; imagePushedAt: string; imageManifestMediaType: string }

export class CodeBuildBuilder implements ImageBuilder {
  constructor(private cfg: CodeBuildConfig, private command = run) {
    if (!cfg.project || !cfg.region || !cfg.publicKey || !cfg.signingKey || !cfg.recipeBucket ||
        !/^[a-z0-9][a-z0-9._/-]*$/.test(cfg.repository) || !/^\d{12}$/.test(cfg.account)) throw new Error("invalid CodeBuild settings");
  }
  private async aws<T>(args: string[], allowMissing = false): Promise<T | undefined> {
    const r = await this.command("aws", [...args, "--region", this.cfg.region, "--output", "json", "--no-cli-pager"], { timeoutMs: 90_000 });
    if (allowMissing && r.code && r.stderr.includes("ImageNotFoundException")) return;
    if (r.code) throw new Error("AWS image operation failed: " + args[1]);
    return JSON.parse(r.stdout.trim() || "null");
  }

  private async manifest(request: BuildRequest, run?: Build) {
    const response = await this.aws<{ imageDetails: Detail[] }>(["ecr", "describe-images", "--registry-id", this.cfg.account,
      "--repository-name", this.cfg.repository, "--image-ids", "imageTag=" + request.key], !run);
    if (!response) return;
    const info = response.imageDetails[0];
    if (!info || !info.imageTags.includes(request.key) || !digestPattern.test(info.imageDigest) ||
        !["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"].includes(info.imageManifestMediaType) ||
        run && run.exportedEnvironmentVariables?.find(v => v.name === "IMAGE_DIGEST")?.value !== info.imageDigest) {
      throw new Error("CodeBuild and ECR manifest mismatch");
    }
    const reference = this.cfg.account + ".dkr.ecr." + this.cfg.region + ".amazonaws.com/" + this.cfg.repository + "@" + info.imageDigest;
    const config = await this.command("crane", ["config", reference]);
    if (config.code) throw new Error("ECR image configuration unavailable");
    const actual = JSON.parse(config.stdout);
    if (actual.os !== request.platform.os || actual.architecture !== request.platform.architecture) throw new Error("ECR image platform mismatch");
    const annotations = ["-a", "recipe=" + request.recipeDigest, "-a", "environment=" + request.environmentDigest,
      "-a", "platform=" + actual.os + "/" + actual.architecture];
    const verify = () => this.command("cosign", ["verify", "--insecure-ignore-tlog=true", "--key", this.cfg.publicKey, ...annotations, reference]);
    let valid = await verify();
    if (valid.code && run) {
      const signature = await this.command("cosign", ["sign", "--yes", "--tlog-upload=false", "--key", this.cfg.signingKey,
        "-a", "buildId=" + run.id, "-a", "logRef=" + run.logs.deepLink, ...annotations, reference]);
      if (signature.code) throw new Error("ECR signing failed");
      valid = await verify();
    }
    if (valid.code) throw new Error("ECR signature or annotations failed verification");
    const [statement] = JSON.parse(valid.stdout);
    const signed = statement.optional;
    if (!signed?.buildId?.startsWith(this.cfg.project + ":") || !signed?.logRef || run && signed.buildId !== run.id) {
      throw new Error("missing trusted CodeBuild provenance");
    }
    const image: ManagedImage = {
      reference, builder: "codebuild:" + this.cfg.project, buildId: signed.buildId, logRef: signed.logRef,
      recipeDigest: request.recipeDigest, platform: request.platform, environmentDigest: request.environmentDigest,
      builtAt: info.imagePushedAt, durationMs: run ? Date.parse(run.endTime) - Date.parse(run.startTime) : 0,
    };
    assertImage(image, request);
    return image;
  }
  lookup(request: BuildRequest) { return this.manifest(request); }

  async submit(request: BuildRequest) {
    const dir = mkdtempSync(join(tmpdir(), "devstudio-codebuild-"));
    try {
      const file = join(dir, "Dockerfile");
      writeFileSync(file, request.recipe, { mode: 0o600 });
      await this.aws(["s3api", "put-object", "--bucket", this.cfg.recipeBucket, "--key", "recipes/" + request.key,
        "--checksum-sha256", Buffer.from(request.recipeDigest.slice(7), "hex").toString("base64"), "--body", file]);
      const env = [{ name: "RECIPE_KEY", value: request.key }, { name: "RECIPE_HASH", value: request.recipeDigest.slice(7) },
        { name: "BUILD_PLATFORM", value: request.platform.os + "/" + request.platform.architecture }];
      const args = ["codebuild", "start-build", "--project-name", this.cfg.project, "--idempotency-token", request.key,
        "--environment-variables-override", JSON.stringify(env)];
      const start = () => this.aws<{ build: Build }>(args);
      const response = await start().catch(() => start());
      if (!response?.build.id.startsWith(this.cfg.project + ":")) throw new Error("unrecognized CodeBuild run");
      return response.build.id;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  async status(id: string, request: BuildRequest): Promise<BuildStatus> {
    const jobs = await this.aws<{ builds: Build[] }>(["codebuild", "batch-get-builds", "--ids", id]);
    const run = jobs?.builds[0];
    if (!run || run.id !== id || run.projectName !== this.cfg.project) throw new Error("unexpected CodeBuild run");
    if (run.buildStatus === "IN_PROGRESS") return { state: "pending" };
    if (run.buildStatus !== "SUCCEEDED") return { state: "failed", reason: "CodeBuild ended in " + run.buildStatus };
    const image = await this.manifest(request, run);
    if (!image) throw new Error("missing ECR image");
    return { state: "succeeded", image };
  }
  async cancel(id: string) { await this.aws(["codebuild", "stop-build", "--id", id]); }
}
