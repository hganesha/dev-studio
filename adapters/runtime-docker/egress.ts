import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../packages/common/fsutil.ts";

const IMAGE = "node:22-alpine";
const proxySource = () => readFileSync(new URL("./model-proxy.mjs", import.meta.url), "utf8");
const docker = (args: string[], timeoutMs = 15_000) => run("docker", args, { timeoutMs });
/** model-broker: where the proxy container finds its brokered routes, keys included */
const BROKER_FILE = "/run/devstudio/model-brokers.json";
const READY = "devstudio model proxy ready";

/** wave2-B2: a brokered route for a bound model connection: the proxy signs requests to `origin` with `key` in `header`. */
export interface BrokeredModelRoute { id: string; origin: string; header: "authorization" | "x-api-key"; key: string }

/**
 * Starts the model proxy beside an isolated runtime. `hosts` are the only destinations it reaches: the bound model
 * connection's hosts, or the harness's fixed endpoints for a run with no connection (runtime-planner.ts).
 *
 * model-broker: a brokered route's key never appears on a command line, in a container's environment (both visible in
 * `docker inspect`) or in the agent's container. It is written to a private file outside the data directory, mounted read-only
 * into the proxy container alone, and removed from the host once the proxy has read it.
 */
export async function provisionModelProxy(runtimeId: string, privateNetwork: string, hosts: string[], brokers: BrokeredModelRoute[] = []) {
  if (!hosts.length || hosts.some(host => !/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(host))) throw new Error("no approved model endpoints configured");
  if (brokers.some(route => !/^[a-z0-9-]{1,64}$/.test(route.id) || !hosts.includes(new URL(route.origin).hostname))) throw new Error("a brokered model route is outside the approved endpoints");
  const bridge = `${privateNetwork}-egress`;
  const proxy = `${runtimeId}-model-proxy`;
  if ((await docker(["image", "inspect", IMAGE])).code && (await docker(["pull", IMAGE], 180_000)).code) {
    throw new Error("could not obtain model proxy runtime image");
  }
  if ((await docker(["network", "create", bridge])).code) throw new Error("could not create proxy uplink");
  // Only the proxy has an uplink. Its port is available on the private Docker network and is never published.
  const script = proxySource() +
    `\nconst routes = ${brokers.length ? `JSON.parse((await import("node:fs")).readFileSync(${JSON.stringify(BROKER_FILE)}, "utf8"))` : "[]"};` +
    "\ncreateModelProxy(JSON.parse(process.env.MODEL_HOSTS), { brokers: Object.fromEntries(routes.map(r => [r.id, { origin: r.origin, header: r.header, key: r.key }])) })" +
    `.listen(8080, "0.0.0.0", () => console.log(${JSON.stringify(READY)}));`;
  // a Linux bind mount keeps the host owner, so the proxy runs as this user there to read its 0600 file (Docker Desktop maps it)
  const user = process.platform === "linux" && process.getuid?.() ? `${process.getuid()}:${process.getgid?.()}` : "1000:1000";
  const secrets = brokers.length ? mkdtempSync(join(tmpdir(), "devstudio-model-broker-")) : undefined;
  try {
    if (secrets) writeFileSync(join(secrets, "routes.json"), JSON.stringify(brokers.map(({ id, origin, header, key }) => ({ id, origin, header, key }))), { mode: 0o600, flag: "wx" });
    const created = await run("docker", ["run", "-d", "--name", proxy, "--network", bridge, "--label", `org.devstudio.runtime=${runtimeId}`,
      "--user", user, "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
      "--memory", "96m", "--cpus", "0.25", "--pids-limit", "64", "--env", `MODEL_HOSTS=${JSON.stringify(hosts)}`,
      ...(secrets ? ["--mount", `type=bind,source=${join(secrets, "routes.json")},target=${BROKER_FILE},readonly`] : []),
      IMAGE, "node", "--input-type=module", "-e", script], { timeoutMs: 15_000 });
    if (created.code) throw new Error("model proxy did not start");
    // the routes are read once, at start: wait for that before removing them from the host
    if (secrets) await proxyReady(proxy);
  } finally {
    if (secrets) rmSync(secrets, { recursive: true, force: true });
  }
  if ((await docker(["network", "connect", privateNetwork, proxy])).code) throw new Error("could not connect proxy to private network");
  return { proxy, url: `http://${proxy}:8080`, hosts, brokered: Object.fromEntries(brokers.map(r => [r.id, `http://${proxy}:8080/broker/${r.id}`])) };
}

/** model-broker: the proxy logs its ready line once it has read its routes and listens. */
async function proxyReady(proxy: string) {
  for (let i = 0; i < 50; i++) {
    const logs = await docker(["logs", proxy], 5_000);
    if (logs.stdout.includes(READY)) return;
    if ((await docker(["inspect", "-f", "{{.State.Running}}", proxy], 5_000)).stdout.trim() === "false") break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error("model proxy did not load its brokered routes");
}

export async function verifyModelProxy(runtimeId: string, proxy: string) {
  for (let i = 0; i < 20; i++) {
    if (!(await docker(["exec", runtimeId, "bash", "-c",
      'exec 3<>"/dev/tcp/$1/8080" && printf "GET /healthz HTTP/1.0\\r\\n\\r\\n" >&3 && read -r status <&3 && [[ "$status" == *" 200 "* ]]',
      "model-check", proxy], 2_000)).code) return;
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error("model proxy is not reachable from the isolated runtime");
}
