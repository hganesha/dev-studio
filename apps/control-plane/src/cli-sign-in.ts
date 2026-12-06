import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";

const hash = (value: string) => createHash("sha256").update(value).digest("base64url");
const directory = join(homedir(), ".devstudio", "sessions");
const sessionFile = (origin: string) => join(directory, hash(origin) + ".json");

function originOf(api: string) {
  const url = new URL(api);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/api" || url.search || url.hash) {
    throw new Error("Set DEVSTUDIO_API to the HTTPS Studio address ending in /api.");
  }
  return url.origin;
}

function saved(origin: string) {
  try {
    const { token, expires } = JSON.parse(readFileSync(sessionFile(origin), "utf8"));
    if (typeof token === "string" && expires > Date.now()) return token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function bearer(api: string) {
  return process.env.DEVSTUDIO_TOKEN || (api.startsWith("https://") ? saved(originOf(api)) : undefined);
}

export async function login(api: string) {
  if (process.env.DEVSTUDIO_TOKEN) throw new Error("Unset DEVSTUDIO_TOKEN before signing in interactively.");
  const origin = originOf(api);
  const verifier = randomBytes(32).toString("base64url");
  const input = createInterface({ input: process.stdin, output: process.stderr });
  let code: string;
  try {
    code = await input.question("Open " + origin + "/auth/login?cli=" + hash(verifier) + "\nEnter your one-time code\n");
  } finally { input.close(); }
  const response = await fetch(origin + "/auth/cli", { method: "POST", redirect: "error",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ code: code.trim(), verifier }) });
  if (!response.ok) throw new Error("Sign-in failed. Check the Studio address and request a fresh code.");
  const { token, expires } = await response.json() as { token: string; expires: number };
  if (!/^[\w-]{43}$/.test(token) || !Number.isSafeInteger(expires) || expires <= Date.now()) throw new Error("Invalid Studio session.");
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const temporary = join(directory, randomBytes(16).toString("hex"));
  try {
    writeFileSync(temporary, JSON.stringify({ token, expires }), { mode: 0o600, flag: "wx" });
    renameSync(temporary, sessionFile(origin));
  } finally { rmSync(temporary, { force: true }); }
  console.log("Signed in to " + origin + " until " + new Date(expires).toISOString());
}

export async function logout(api: string) {
  const origin = originOf(api);
  const token = saved(origin);
  if (token) {
    const response = await fetch(origin + "/auth/logout", { method: "POST", redirect: "error", headers: { authorization: "Bearer " + token } });
    if (!response.ok) throw new Error("Studio could not revoke the session. Retry logout.");
  }
  rmSync(sessionFile(origin), { force: true });
  console.log("Signed out of " + origin);
}
