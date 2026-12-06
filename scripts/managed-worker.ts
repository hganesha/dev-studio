/** Launch the unmodified pull-v1 daemon with a private rotating ticket. Provider credentials never enter a job. */
import { awsInstanceProof } from "../adapters/cloud-aws/identity.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { googleInstanceProof } from "../adapters/cloud-gcp/google.ts";
import { ROOT } from "../packages/common/fsutil.ts";

async function instanceProof(provider: string, origin: string, nonce: string): Promise<string> {
  if (provider === "gcp") return googleInstanceProof(origin, nonce);
  if (provider === "aws") return awsInstanceProof(process.env.AWS_REGION ?? "", nonce);
  if (provider === "azure") {
    const url = "http://169.254.169.254/metadata/attested/document?api-version=2021-02-01&nonce=" + nonce;
    const response = await fetch(url, { headers: { Metadata: "true" }, signal: AbortSignal.timeout(5000), redirect: "error" });
    if (!response.ok) throw new Error("Azure worker attestation unavailable");
    return (await response.json()).signature;
  }
  throw new Error("unknown managed worker provider");
}

async function enroll(provider: string, origin: string) {
  async function post(body: object) {
    const response = await fetch(origin + "/api/runners/enroll", { method: "POST", body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" }, redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error("worker enrollment failed with HTTP " + response.status);
    return response.json();
  }
  const { nonce } = await post({});
  if (!/^\d{10}$/.test(nonce)) throw new Error("invalid worker challenge");
  const { token, runnerId, poolId, expiresAt } = await post({ nonce, proof: await instanceProof(provider, origin, nonce) });
  if (!/^[0-9a-f]{64}$/.test(token) || !/^vm-[a-zA-Z0-9_.-]{1,110}$/.test(runnerId) || !/^[a-z0-9-]{1,50}$/.test(poolId)) {
    throw new Error("invalid worker enrollment");
  }
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw new Error("invalid worker ticket expiry");
  return { runnerId, poolId, token, expiresAt };
}

const origin = process.env.DEVSTUDIO_PUBLIC_ORIGIN;
const provider = process.env.DEVSTUDIO_MANAGED_PROVIDER;
if (!provider || !origin || !origin.startsWith("https://") || origin !== new URL(origin).origin || !process.env.DEVSTUDIO_IMAGE_PUBLIC_KEY) {
  throw new Error("configure a provider, HTTPS controller origin and trusted image verification key");
}
const dir = mkdtempSync(join(tmpdir(), "studio-enrollment-"));
chmodSync(dir, 0o700);
const ticket = join(dir, "ticket");
function rotate(token: string) {
  writeFileSync(ticket + ".new", token, { mode: 0o600 });
  renameSync(ticket + ".new", ticket);
}
try {
  const requestTicket = () => enroll(provider, origin);
  const first = await requestTicket();
  rotate(first.token);
  const daemon = spawn(process.execPath, ["--import", "tsx", join(ROOT, "apps/runner-daemon/src/daemon.ts"), "--api", origin + "/api",
    "--jobs", "--runtime", "docker", "--id", first.runnerId, "--pool", first.poolId, "--token-file", ticket], { cwd: ROOT, stdio: "inherit" });
  let stopped = false;
  const renewAfter = (expiresAt: number) => Math.max(1000, Math.min(120_000, Math.floor((expiresAt - Date.now()) / 2)));
  let timer = setTimeout(renew, renewAfter(first.expiresAt));
  async function renew() {
    let retryMs = 5000;
    try {
      const next = await requestTicket();
      if (next.runnerId !== first.runnerId || next.poolId !== first.poolId) throw new Error("worker assignment changed");
      if (stopped) return;
      rotate(next.token);
      retryMs = renewAfter(next.expiresAt);
    } catch { console.error("worker ticket renewal failed"); }
    if (!stopped) timer = setTimeout(renew, retryMs);
  }
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => daemon.kill(signal));
  try { process.exitCode = (await once(daemon, "exit"))[0] ?? 1; }
  finally { stopped = true; clearTimeout(timer); }
} finally { rmSync(dir, { recursive: true, force: true }); }
