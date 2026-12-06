import { join } from "node:path";
import { rmSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { digestOf, sha256 } from "../common/canonical.ts";
import { readJson, writeJsonAtomic } from "../common/fsutil.ts";
import type { ManagedImage, PhysicalRuntimePlan } from "../contracts/index.ts";
import type { BuildRequest, ImageBuilder } from "./contracts.ts";

export const digestPattern = /^sha256:[0-9a-f]{64}$/;
export const pinnedImage = /^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?\/[a-z0-9][a-z0-9._/-]*@sha256:[a-f0-9]{64}$/;

export function buildRequest(plan: PhysicalRuntimePlan, scope: string): BuildRequest {
  const recipe = plan.artifacts.find(a => a.kind === "dockerfile")?.content;
  if (!recipe || !plan.platform || !digestPattern.test(plan.environmentDigest)) throw new Error("missing locked image recipe or platform");
  const recipeDigest = "sha256:" + sha256(recipe);
  const { platform, environmentDigest } = plan;
  const key = sha256(digestOf({ scope, platform, environmentDigest, recipeDigest }));
  return { key, recipe, recipeDigest, environmentDigest, platform };
}

export function assertImage(image: ManagedImage, request: BuildRequest) {
  if (!pinnedImage.test(image.reference) || image.environmentDigest !== request.environmentDigest ||
      image.recipeDigest !== request.recipeDigest || image.platform.os !== request.platform.os ||
      image.platform.architecture !== request.platform.architecture || !image.buildId || !image.builder || !image.logRef) {
    throw new Error("managed image does not match the approved platform, recipe or lock");
  }
}

interface SharedBuild<T> { promise: Promise<T>; abort: AbortController; users: number }

/** A single-writer controller journals the provider run ID so a restart resumes polling the same build.
 * A caller leaving a shared build cancels the provider job only when the last waiter leaves. */
export class Builds<T> {
  private active = new Map<string, SharedBuild<T>>();
  constructor(private driver: ImageBuilder<T>, private journal?: string, private pollMs = 3000, private timeoutMs = 30 * 60_000) {}

  async get(request: BuildRequest, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    let task = this.active.get(request.key);
    if (!task) {
      const abort = new AbortController();
      const promise = this.run(request, abort.signal).finally(() => this.active.delete(request.key));
      task = { promise, abort, users: 0 };
      this.active.set(request.key, task);
    }
    task.users++;
    let rejectAbort = () => {};
    const cancelled = new Promise<never>((_, reject) => { rejectAbort = () => reject(signal?.reason); });
    signal?.addEventListener("abort", rejectAbort, { once: true });
    try { return await Promise.race([task.promise, cancelled]); }
    finally {
      signal?.removeEventListener("abort", rejectAbort);
      if (--task.users === 0 && signal?.aborted) {
        task.abort.abort();
        await task.promise.catch(() => {});
      }
    }
  }

  private async run(request: BuildRequest, signal: AbortSignal) {
    if (!/^[a-f0-9]{64}$/.test(request.key)) throw new Error("invalid build key");
    const path = this.journal && join(this.journal, request.key + ".json");
    let id = path ? readJson<{ id?: string }>(path, {}).id : undefined;
    if (!id) {
      const image = await this.driver.lookup(request);
      if (image) return image;
      signal.throwIfAborted();
      id = await this.driver.submit(request);
      if (path) writeJsonAtomic(path, { id });
    }
    const deadline = Date.now() + this.timeoutMs;
    for (;;) {
      if (signal.aborted || Date.now() >= deadline) {
        await this.driver.cancel(id);
        if (path) rmSync(path, { force: true });
        throw new Error(signal.aborted ? "image build cancelled" : "image build timed out");
      }
      const status = await this.driver.status(id, request);
      if (status.state !== "pending") {
        if (path) rmSync(path, { force: true });
        if (status.state === "failed") throw new Error(status.reason);
        return status.image;
      }
      try { await delay(this.pollMs, undefined, { signal }); }
      catch (error) { if (!signal.aborted) throw error; }
    }
  }
}
