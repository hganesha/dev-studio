import { openProfile } from "../../packages/desktop-host/startup.ts";
import { MacHost } from "./host.ts";
import { isAbsolute } from "node:path";

async function main() {
  const [operation, profileDir, value, instanceId, path] = process.argv.slice(2);
  if (!profileDir || !isAbsolute(profileDir)) throw new Error("A macOS profile directory is required.");
  if (operation === "local") {
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of process.stdin) {
      length += chunk.length;
      if (length > 32) throw new Error("Invalid Keychain response.");
      chunks.push(chunk);
    }
    const key = Buffer.concat(chunks);
    try {
      const session = await openProfile({ mode: "local", dataDir: profileDir, port: 0 }, new MacHost(profileDir, key));
      console.log(JSON.stringify(session));
    } finally { key.fill(0); for (const chunk of chunks) chunk.fill(0); }
    return;
  }
  const host = new MacHost(profileDir);
  if (operation === "hosted") {
    console.log(JSON.stringify(await openProfile({ mode: "hosted", origin: value }, host)));
    return;
  }
  if (operation !== "register") throw new Error("Unknown launcher operation.");
  const origin = new URL(value);
  if (origin.origin !== value || origin.protocol !== "http:" || origin.hostname !== "127.0.0.1") throw new Error("Local Studio is required.");
  const request = { redirect: "error" as const, signal: AbortSignal.timeout(30_000) };
  const status = await fetch(origin.origin + "/api/startup", request);
  if (!status.ok || (await status.json()).instanceId !== instanceId) throw new Error("Reopen your local Studio before adding a repository.");
  const canonicalPath = await host.resolveRepositoryPath(path);
  const response = await fetch(origin.origin + "/api/repositories/register", {
    ...request, method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: canonicalPath }),
  });
  if (!response.ok) throw new Error(`Studio could not register this repository (HTTP ${response.status}).`);
  console.log(JSON.stringify({ name: (await response.json()).name }));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
