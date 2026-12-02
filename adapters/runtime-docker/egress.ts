import { readFileSync } from "node:fs";
import { run } from "../../packages/common/fsutil.ts";

const IMAGE = "node:22-alpine";
const proxySource = () => readFileSync(new URL("./model-proxy.mjs", import.meta.url), "utf8");
const docker = (args: string[], timeoutMs = 15_000) => run("docker", args, { timeoutMs });

export async function provisionModelProxy(runtimeId: string, privateNetwork: string, hosts: string[]) {
  if (!hosts.length || hosts.some(host => !/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(host))) throw new Error("no approved model endpoints configured");
  const bridge = `${privateNetwork}-egress`;
  const proxy = `${runtimeId}-model-proxy`;
  if ((await docker(["image", "inspect", IMAGE])).code && (await docker(["pull", IMAGE], 180_000)).code) {
    throw new Error("could not obtain model proxy runtime image");
  }
  if ((await docker(["network", "create", bridge])).code) throw new Error("could not create proxy uplink");
  // Only the proxy has an uplink. Its port is available on the private Docker network and is never published.
  const script = proxySource() + "\ncreateModelProxy(JSON.parse(process.env.MODEL_HOSTS)).listen(8080, '0.0.0.0');";
  const created = await docker(["run", "-d", "--name", proxy, "--network", bridge, "--label", `org.devstudio.runtime=${runtimeId}`,
    "--user", "1000:1000", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
    "--memory", "96m", "--cpus", "0.25", "--pids-limit", "64",
    "--env", `MODEL_HOSTS=${JSON.stringify(hosts)}`, IMAGE, "node", "--input-type=module", "-e", script]);
  if (created.code) throw new Error("model proxy did not start");
  if ((await docker(["network", "connect", privateNetwork, proxy])).code) throw new Error("could not connect proxy to private network");
  return { proxy, url: `http://${proxy}:8080`, hosts };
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
