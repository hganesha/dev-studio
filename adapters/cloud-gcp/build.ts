import type { ManagedImage } from "../../packages/contracts/index.ts";
import { run } from "../../packages/common/fsutil.ts";
import { assertImage, digestPattern, pinnedImage } from "../../packages/managed-runtime/builds.ts";
import type { BuildRequest, BuildStatus, ImageBuilder } from "../../packages/managed-runtime/contracts.ts";
import { accountEmail, googleRequest, projectId } from "./google.ts";

export interface CloudBuildConfig {
  project: string;
  region: string;
  repository: string;
  builderImage: string;
  buildAccount: string;
  signingKey: string;
  publicKey: string;
}

interface Build {
  id: string;
  status: string;
  serviceAccount: string;
  startTime: string;
  finishTime: string;
  logUrl: string;
  tags: string[];
  steps: { name: string; entrypoint?: string; args?: string[] }[];
  results?: { images?: { name: string; digest: string }[] };
}
const pending = new Set(["PENDING", "QUEUED", "WORKING"]);

export class CloudBuild implements ImageBuilder {
  private readonly base: string;
  private readonly path: string;
  private readonly account: string;
  constructor(private cfg: CloudBuildConfig, private request = googleRequest(), private command = run) {
    if (!projectId.test(cfg.project) || !/^[a-z]+-[a-z]+[0-9]+$/.test(cfg.region) ||
        !/^[a-z][a-z0-9-]{0,62}$/.test(cfg.repository) || !accountEmail.test(cfg.buildAccount) ||
        !pinnedImage.test(cfg.builderImage) || !cfg.signingKey || !cfg.publicKey) throw Error("Invalid Cloud Build configuration");
    this.base = `https://cloudbuild.googleapis.com/v1/projects/${cfg.project}/locations/${cfg.region}/builds`;
    this.path = `${cfg.region}-docker.pkg.dev/${cfg.project}/${cfg.repository}/environment`;
    this.account = `projects/${cfg.project}/serviceAccounts/${cfg.buildAccount}`;
  }

  private step(r: BuildRequest) {
    if (r.platform.os !== "linux" || r.platform.architecture !== "amd64" || !/^[a-f0-9]{64}$/.test(r.key)) {
      throw Error("The GCP managed builder requires a Linux amd64 recipe");
    }
    // No repository or environment secrets are uploaded. Only the generated recipe is sent to the builder.
    const recipe = Buffer.from(r.recipe).toString("base64");
    return { name: this.cfg.builderImage, entrypoint: "sh",
      args: ["-ec", `echo ${recipe} | base64 -d | docker build --platform linux/amd64 -t ${this.path}:${r.key} -`] };
  }

  private async recent(r: BuildRequest) {
    this.step(r);
    const query = new URLSearchParams({ filter: "tags=studio-" + r.key, pageSize: "1" });
    return (await this.request<{ builds?: Build[] }>(this.base + "?" + query)).builds?.[0];
  }

  private async admit(build: Build, r: BuildRequest, sign: boolean) {
    const step = this.step(r);
    const actual = build.steps[0];
    const result = build.results?.images?.find(i => i.name === this.path + ":" + r.key);
    const elapsed = Date.parse(build.finishTime) - Date.parse(build.startTime);
    if (build.steps.length !== 1 || actual.name !== step.name || actual.entrypoint !== step.entrypoint ||
        JSON.stringify(actual.args) !== JSON.stringify(step.args) || build.serviceAccount !== this.account ||
        !build.tags.includes("studio-" + r.key) || !result || !digestPattern.test(result.digest) || !Number.isFinite(elapsed) || elapsed < 0) {
      throw Error("Cloud Build provenance does not match the approved build");
    }
    const image: ManagedImage = { builder: "google-cloud-build", buildId: build.id, logRef: build.logUrl,
      reference: this.path + "@" + result.digest, platform: r.platform, recipeDigest: r.recipeDigest,
      environmentDigest: r.environmentDigest, builtAt: build.finishTime, durationMs: elapsed };
    assertImage(image, r);
    const args = ["-a", "recipe=" + r.recipeDigest, "-a", "environment=" + r.environmentDigest, "-a", "platform=linux/amd64", image.reference];
    if (sign && (await this.command("cosign", ["sign", "--yes", "--tlog-upload=false", "--key", this.cfg.signingKey, ...args], { timeoutMs: 120_000 })).code) {
      throw Error("Artifact Registry image signing failed");
    }
    if ((await this.command("cosign", ["verify", "--insecure-ignore-tlog=true", "--key", this.cfg.publicKey, ...args], { timeoutMs: 90_000 })).code) {
      throw Error("Artifact Registry image signature verification failed");
    }
    return image;
  }

  async lookup(r: BuildRequest) {
    const build = await this.recent(r);
    if (build?.status === "SUCCESS") return this.admit(build, r, false);
    if (build && pending.has(build.status)) throw Error("A matching build is already pending in Cloud Build");
  }
  async submit(r: BuildRequest) {
    const body = { steps: [this.step(r)], serviceAccount: this.account, tags: ["studio-" + r.key],
      images: [this.path + ":" + r.key], options: { logging: "CLOUD_LOGGING_ONLY" }, timeout: "1800s" };
    const operation = await this.request<{ metadata?: { build?: { id?: string } } }>(this.base, body);
    const id = operation.metadata?.build?.id;
    if (!id) throw Error("Missing Cloud Build operation ID. Reconcile provider history before retrying");
    return id;
  }
  async status(id: string, r: BuildRequest): Promise<BuildStatus> {
    const build = await this.request<Build>(this.base + "/" + encodeURIComponent(id));
    if (id !== build.id) throw Error("Unexpected Cloud Build ID");
    if (pending.has(build.status)) return { state: "pending" };
    if (build.status !== "SUCCESS") return { state: "failed", reason: "Cloud Build ended in " + build.status };
    return { state: "succeeded", image: await this.admit(build, r, true) };
  }
  async cancel(id: string) { await this.request(this.base + "/" + encodeURIComponent(id) + ":cancel", {}); }
}
