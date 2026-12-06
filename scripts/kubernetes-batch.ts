import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { KubernetesBatchAdapter, type KubernetesBatchConfig } from "../adapters/runtime-kubernetes/index.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { digestOf } from "../packages/common/canonical.ts";
import type { PhysicalRuntimePlan } from "../packages/contracts/index.ts";

const [action, configFile, source, separator, command, ...args] = process.argv.slice(2);
if (action !== "--run" || !configFile || !source || separator !== "--" || !command) {
  throw new Error("Usage: kubernetes-batch.ts --run config.json clean-checkout -- executable [argument ...]");
}
const config: KubernetesBatchConfig & { cpu: number; memoryGB: number; diskGB: number } = JSON.parse(readFileSync(configFile, "utf8"));
const adapter = new KubernetesBatchAdapter(config, new ArtifactStore());
const { image, namespace, architecture, cpu, memoryGB, diskGB } = config;
const plan: PhysicalRuntimePlan = {
  id: "kubernetes-batch", runtime: "kubernetes", platform: { os: "linux", architecture }, runnerId: namespace, poolId: namespace,
  environmentDigest: digestOf({ image, architecture, cpu, memoryGB, diskGB, services: config.services }), imageKey: image.split("@")[1], dependencyCacheKey: "-",
  cacheStatus: "not-applicable", reuseStrategy: "exact-image", artifacts: [], candidates: [], estimatedProvisioningSeconds: 0,
  resources: { cpu, memoryGB, diskGB, profile: "standard-implementation" }, serviceSpecs: config.services,
};
const stop = new AbortController();
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => stop.abort());
const serviceImageIds = Object.fromEntries((config.services ?? []).map(service => [service.componentId, service.image]));
const runtime = await adapter.provision(plan, resolve(source), { imageId: image, serviceImageIds });
try {
  await adapter.enforce(runtime, { network: "restricted", privileged: false, allowPaths: [], denyPaths: [], cpu, memoryGB });
  stop.signal.throwIfAborted();
  const code = await new Promise<number | null>((done, reject) => {
    stop.signal.addEventListener("abort", () => done(null), { once: true });
    void adapter.launch(runtime, { command, args, env: {}, cwd: "/workspace", keepStdinOpen: config.interactive },
      (stream, line) => process[stream].write(line + "\n"), done).then(async () => {
        if (!config.interactive) return;
        process.stdin.setEncoding("utf8");
        for await (const line of process.stdin) await adapter.writeInput(runtime, String(line));
        await adapter.writeInput(runtime, null);
      }).catch(reject);
  });
  if (code === null) throw new Error("Kubernetes batch interrupted or pod lost");
  const checkpoint = await adapter.checkpoint(runtime);
  console.error(JSON.stringify({ runtimeId: runtime.runtimeId, commit: config.commit, code, checkpoint }));
  process.exitCode = code;
} finally {
  if (config.interactive) process.stdin.destroy();
  await adapter.release(runtime);
}
