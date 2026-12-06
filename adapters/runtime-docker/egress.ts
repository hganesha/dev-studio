import { readFileSync } from "node:fs";
import { run } from "../../packages/common/fsutil.ts";

const IMAGE = "node:22-alpine";
const proxySource = () => readFileSync(new URL("./model-proxy.mjs", import.meta.url), "utf8");
const docker = (args: string[], timeoutMs = 15_000) => run("docker", args, { timeoutMs });

/**
 * wave2-B2: a brokered route for a bound model connection: the proxy signs requests to `origin` with `key` in `header`.
 * TODO(wave2-merge): the Docker runtime (chunk A's index.ts) passes none yet, because no harness integration can take the
 * proxy's `/broker/<id>` address as its provider base URL; until then the connection's preflight line says so.
 */
export interface BrokeredModelRoute { id: string; origin: string; header: "authorization" | "x-api-key"; key: string }

/**
 * Starts the model proxy beside an isolated runtime. `hosts` are the only destinations it reaches: the bound model
 * connection's hosts, or the harness's fixed endpoints for a run with no connection (runtime-planner.ts). A brokered route's
 * key reaches the proxy container through the Docker client's environment, never its command line or the agent's container.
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
  // wave2-B2: routes without their keys on the command line; each key is a variable named here and valued from the client env
  const routes = brokers.map(({ id, origin, header }, n) => ({ id, origin, header, keyEnv: `MODEL_BROKER_KEY_${n}` }));
  const script = proxySource() + "\nconst routes = JSON.parse(process.env.MODEL_BROKERS || '[]');" +
    "\ncreateModelProxy(JSON.parse(process.env.MODEL_HOSTS), { brokers: Object.fromEntries(routes.map(r => [r.id, { origin: r.origin, header: r.header, key: process.env[r.keyEnv] }])) }).listen(8080, '0.0.0.0');";
  const created = await run("docker", ["run", "-d", "--name", proxy, "--network", bridge, "--label", `org.devstudio.runtime=${runtimeId}`,
    "--user", "1000:1000", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
    "--memory", "96m", "--cpus", "0.25", "--pids-limit", "64",
    "--env", `MODEL_HOSTS=${JSON.stringify(hosts)}`, ...(routes.length ? ["--env", `MODEL_BROKERS=${JSON.stringify(routes)}`] : []),
    ...routes.flatMap(route => ["--env", route.keyEnv]), IMAGE, "node", "--input-type=module", "-e", script],
  { timeoutMs: 15_000, env: { ...process.env, ...Object.fromEntries(brokers.map((route, n) => [`MODEL_BROKER_KEY_${n}`, route.key])) } });
  if (created.code) throw new Error("model proxy did not start");
  if ((await docker(["network", "connect", privateNetwork, proxy])).code) throw new Error("could not connect proxy to private network");
  return { proxy, url: `http://${proxy}:8080`, hosts, brokered: Object.fromEntries(routes.map(r => [r.id, `http://${proxy}:8080/broker/${r.id}`])) };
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
