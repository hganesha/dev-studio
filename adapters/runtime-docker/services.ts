import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../packages/common/fsutil.ts";
import { SERVICE_RESERVATION, serviceEnvironmentPrefix, type ResourceBinding, type RuntimeService } from "../../packages/contracts/index.ts";

const docker = (args: string[]) => run("docker", args, { timeoutMs: 120_000 });

export async function runWithContainerEnv(options: string[], image: string, command: string[], env: Record<string, string>) {
  const entries = Object.entries(env);
  if (entries.some(([key, value]) => !/^[A-Z_][A-Z0-9_]*$/.test(key) ||
      typeof value !== "string" || /[\0\r\n]/.test(value))) throw new Error("invalid container environment variable");
  if (!entries.length) return docker(["run", ...options, image, ...command]);
  const dir = mkdtempSync(join(tmpdir(), "devstudio-docker-env-"));
  try {
    const file = join(dir, "env");
    writeFileSync(file, entries.map(([key, value]) => `${key}=${value}`).join("\n") + "\n", { mode: 0o600 });
    return await docker(["run", ...options, "--env-file", file, image, ...command]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const identity = (ref: string) => docker(["image", "inspect", "--format", "{{.Id}}", ref]);

async function resolveImage(reference: string, locked?: string) {
  if (!/^(?!-)[a-zA-Z0-9_./:@-]+$/.test(reference) || locked && !/^sha256:[a-f0-9]{64}$/.test(locked)) {
    throw new Error("invalid service image reference");
  }
  let result = await identity(locked ?? reference);
  if (result.code && !locked) {
    const pull = await docker(["pull", reference]);
    if (!pull.code) result = await identity(reference);
  }
  const id = result.stdout.trim();
  if (result.code || !/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error(`service image unavailable: ${locked ?? reference}`);
  return id;
}

async function untilReady(args: string[], name: string) {
  const end = Date.now() + 45_000;
  do {
    const result = await run("docker", args, { timeoutMs: 3_000 });
    if (!result.code) return;
    await new Promise(resolve => setTimeout(resolve, 500));
  } while (Date.now() < end);
  throw new Error(`service readiness timed out: ${name}`);
}

export async function provisionServices(services: RuntimeService[], runtimeId: string, network: string, locked?: Record<string, string>) {
  const env: Record<string, string> = {};
  const images: Record<string, string> = {};
  const bindings: ResourceBinding[] = [];
  const seen = new Set<string>();
  for (const [index, recipe] of services.entries()) {
    const prefix = serviceEnvironmentPrefix(recipe.componentId);
    if (!/^DEVSTUDIO_[A-Z][A-Z0-9_]+$/.test(prefix) || seen.has(prefix) || !recipe.healthcheck ||
        !Number.isInteger(recipe.port) || recipe.port < 1 || recipe.port > 65535) {
      throw new Error(`invalid service recipe: ${recipe.componentId}`);
    }
    seen.add(prefix);
    if (locked && !locked[recipe.componentId]) throw new Error(`service image missing from locked runtime: ${recipe.componentId}`);
    const image = await resolveImage(recipe.image, locked?.[recipe.componentId]);
    const name = `${runtimeId}-svc-${index + 1}`;
    const serviceEnv = { ...recipe.env };
    if (recipe.passwordEnv) serviceEnv[recipe.passwordEnv] = randomBytes(24).toString("hex");
    const started = await runWithContainerEnv(["-d", "--name", name, "--network", network,
      "--label", `org.devstudio.runtime=${runtimeId}`, "--security-opt", "no-new-privileges:true",
      "--cap-drop", "NET_RAW", "--pids-limit", "512", "--memory", `${SERVICE_RESERVATION.memoryGB * 1024}m`, "--cpus", String(SERVICE_RESERVATION.cpu),
    ], image, recipe.command ?? [], serviceEnv);
    if (started.code) throw new Error(`could not start isolated service: ${recipe.componentId}`);
    await untilReady(["exec", name, "sh", "-c", recipe.healthcheck], recipe.componentId);
    bindings.push({ kind: "service", name: recipe.componentId, endpoint: `${name}:${recipe.port}`, isolation: "per-attempt" });
    env[`${prefix}_HOST`] = name;
    env[`${prefix}_PORT`] = String(recipe.port);
    if (recipe.passwordEnv) env[`${prefix}_PASSWORD`] = serviceEnv[recipe.passwordEnv];
    if (recipe.userEnv && serviceEnv[recipe.userEnv]) env[`${prefix}_USER`] = serviceEnv[recipe.userEnv];
    if (recipe.databaseEnv && serviceEnv[recipe.databaseEnv]) env[`${prefix}_DATABASE`] = serviceEnv[recipe.databaseEnv];
    images[recipe.componentId] = image;
  }
  return { env, images, bindings };
}

export async function verifyServiceNetwork(runtimeId: string, bindings: ResourceBinding[]) {
  for (const binding of bindings) {
    const [host, port] = binding.endpoint.split(":");
    await untilReady(["exec", runtimeId, "bash", "-c", ': > "/dev/tcp/$1/$2"', "service-probe", host, port], binding.name);
  }
}

export async function removeRuntimeResources(runtimeId: string) {
  if (!/^ctr-[a-z0-9]+$/.test(runtimeId)) return;
  const services = await docker(["ps", "-aq", "--filter", `label=org.devstudio.runtime=${runtimeId}`]);
  const ids = services.stdout.trim().split("\n").filter(id => /^[a-f0-9]{12,64}$/.test(id));
  await docker(["rm", "-fv", runtimeId, ...ids]);
  await docker(["network", "rm", `devstudio-${runtimeId}`, `devstudio-${runtimeId}-egress`]);
}
