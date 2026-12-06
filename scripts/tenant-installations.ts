import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadInstallation, renderInstallations } from "../packages/hosting/tenant.ts";

const [action, file, arg, root, ...extra] = process.argv.slice(2);
if (!file || extra.length || !["render", "serve", "backup", "restore"].includes(action)) {
  throw Error("Expected render MANIFEST CONFIG_ROOT STATE_ROOT, serve CONFIG, or backup|restore CONFIG SNAPSHOT_NAME");
}
process.umask(0o077);
if (action === "render") {
  if (!arg || !root) throw Error("Specify the private configuration and state roots");
  process.stdout.write(renderInstallations(JSON.parse(readFileSync(file, "utf8")), arg, root,
    id => Number(execFileSync("/usr/bin/id", ["-u", "ds-" + id], { encoding: "utf8" }).trim())));
} else {
  const installation = loadInstallation(file);
  const { env, tenant, profile, verifyProfile } = installation;
  // Resolve process-global data and cache constants only after removing any inherited
  // controller, cloud, GitHub, client, model, database and runner configuration.
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, env);
  if (action === "serve") {
    if (arg) throw Error("Unexpected tenant server argument");
    verifyProfile(profile, true);
    const { startController, supervise } = await import("../apps/control-plane/src/controller.ts");
    const session = await startController({ tenant, hosted: true, host: "127.0.0.1", port: tenant.port, dataDir: profile });
    supervise(session);
    console.log("Serving " + tenant.host);
  } else {
    if (root || !arg || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(arg)) throw Error("Use a simple tenant snapshot name");
    const snapshot = join(installation.subdir("backups"), arg);
    if (action === "backup") verifyProfile(profile);
    else { verifyProfile(join(snapshot, "data")); installation.bindSnapshot(snapshot); }
    process.argv.splice(2, Infinity, action, snapshot);
    await import("./hosted-backup.ts");
    if (action === "restore") verifyProfile(profile);
    else installation.bindSnapshot(snapshot, true);
  }
}
