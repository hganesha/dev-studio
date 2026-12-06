import { createHmac } from "node:crypto";
import { sha256 } from "../../packages/common/canonical.ts";

const body = "Action=GetCallerIdentity&Version=2011-06-15";
const signedHeaders = "host;x-amz-date;x-amz-security-token;x-devstudio-nonce";
const imds = "http://169.254.169.254/latest/";
const validRegion = (s: string) => /^[a-z]{2}-[a-z]+-\d+$/.test(s);
const hmac = (key: string | Buffer, value: string) => createHmac("sha256", key).update(value).digest();

/** The controller replays only this regional STS GetCallerIdentity request. The signing secret stays on the VM. */
export async function awsInstanceProof(region: string, nonce: string, request = fetch, now = new Date()) {
  if (!validRegion(region)) throw new Error("invalid AWS worker region");
  async function metadata(path: string, options: RequestInit) {
    const response = await request(imds + path, { ...options, redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error("EC2 metadata request failed");
    return response.text();
  }
  const token = await metadata("api/token", { method: "PUT", headers: { "X-aws-ec2-metadata-token-ttl-seconds": "60" } });
  const headers = { "X-aws-ec2-metadata-token": token };
  const base = "meta-data/iam/security-credentials/";
  const role = (await metadata(base, { headers })).trim();
  if (!/^[A-Za-z0-9_+=,.@-]{1,64}$/.test(role)) throw new Error("invalid instance role");
  const creds = JSON.parse(await metadata(base + role, { headers }));
  if (creds.Code !== "Success" || !creds.Token || !creds.SecretAccessKey || !creds.AccessKeyId) throw new Error("EC2 credentials unavailable");
  const date = now.toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
  const short = date.slice(0, 8), scope = short + "/" + region + "/sts/aws4_request";
  const canonical = ["POST", "/", "", "host:sts." + region + ".amazonaws.com", "x-amz-date:" + date,
    "x-amz-security-token:" + creds.Token, "x-devstudio-nonce:" + nonce, "", signedHeaders, sha256(body)].join("\n");
  const key = hmac(hmac(hmac(hmac("AWS4" + creds.SecretAccessKey, short), region), "sts"), "aws4_request");
  const signature = hmac(key, ["AWS4-HMAC-SHA256", date, scope, sha256(canonical)].join("\n")).toString("hex");
  return JSON.stringify({ date, accessKey: creds.AccessKeyId, session: creds.Token, signature });
}

export async function verifyAwsProof(config: { region: string; account: string; role: string }, proof: string, nonce: string,
  request = fetch, now = Date.now()) {
  const { region, account, role } = config;
  if (!validRegion(region) || !/^\d{12}$/.test(account) || !/^[A-Za-z0-9_+=,.@-]{1,64}$/.test(role)) return;
  try {
    const { date, accessKey, session, signature } = JSON.parse(proof);
    if (!/^[A-Z0-9]{16,32}$/.test(accessKey) || !/^\d{8}T\d{6}Z$/.test(date) ||
        !/^[A-Za-z0-9/+=]{1,8192}$/.test(session) || !/^[0-9a-f]{64}$/.test(signature)) return;
    const issued = Date.parse(date.replace(/^(....)(..)(..)T(..)(..)(..)Z$/, "$1-$2-$3T$4:$5:$6Z"));
    if (!(Math.abs(now - issued) <= 60_000)) return;
    const authorization = "AWS4-HMAC-SHA256 Credential=" + accessKey + "/" + date.slice(0, 8) + "/" + region +
      "/sts/aws4_request, SignedHeaders=" + signedHeaders + ", Signature=" + signature;
    const response = await request("https://sts." + region + ".amazonaws.com/", { method: "POST", redirect: "error", body,
      signal: AbortSignal.timeout(5000), headers: { authorization, "x-amz-date": date, "x-amz-security-token": session,
        "x-devstudio-nonce": nonce, "content-type": "application/x-www-form-urlencoded; charset=utf-8" } });
    if (!response.ok) return;
    const arn = (await response.text()).match(/<Arn>([^<]+)<\/Arn>/)?.[1];
    const prefix = "arn:aws:sts::" + account + ":assumed-role/" + role + "/";
    if (!arn?.startsWith(prefix)) return;
    const vmId = arn.slice(prefix.length);
    if (!/^i-[a-f0-9]{8,17}$/.test(vmId)) return;
    return { vmId, expiresAt: issued + 60_000 };
  } catch { return; }
}
