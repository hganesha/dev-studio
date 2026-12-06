import { createHash } from "node:crypto";
import { cpSync, createReadStream, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { claimProfile } from "../apps/control-plane/src/profile-lock.ts";
import { SecretStore } from "../packages/persistence/secrets.ts";

// Profile rows and Git metadata contain absolute paths. The destination host must mount the same path.
const [action, location] = process.argv.slice(2);
if (!["backup", "restore"].includes(action) || !location || !process.env.DEVSTUDIO_DATA || !process.env.DEVSTUDIO_SECRETS_KEY_FILE) {
  throw new Error("Usage: set DEVSTUDIO_DATA and DEVSTUDIO_SECRETS_KEY_FILE, then run hosted-backup.ts backup|restore SNAPSHOT_DIRECTORY.");
}
if (process.env.DEVSTUDIO_POSTGRES_FILE) throw new Error("Use a coordinated database and volume backup for PostgreSQL deployments.");
function canonical(path: string) {
  return existsSync(path) ? realpathSync(path) : join(realpathSync(dirname(resolve(path))), basename(path));
}
const profile = canonical(process.env.DEVSTUDIO_DATA);
const backup = canonical(location);
const key = canonical(process.env.DEVSTUDIO_SECRETS_KEY_FILE);
const contains = (outer: string, inner: string) => inner === outer || inner.startsWith(outer + sep);
if (contains(profile, backup) || contains(backup, profile) || contains(profile, key) || contains(backup, key)) {
  throw new Error("Use separate locations for profile, backup and key.");
}

async function inventory(directory: string) {
  const hash = createHash("sha256");
  let files = 0;
  async function inspect(relative: string) {
    const path = join(directory, relative);
    const info = lstatSync(path);
    if (info.isDirectory()) {
      hash.update(JSON.stringify(["dir", relative]));
      for (const name of readdirSync(path).sort()) await inspect(join(relative, name));
    } else if (info.isSymbolicLink()) {
      hash.update(JSON.stringify(["link", relative, readlinkSync(path)]));
    } else if (info.isFile()) {
      const digest = createHash("sha256");
      for await (const chunk of createReadStream(path)) digest.update(chunk);
      hash.update(JSON.stringify(["file", relative, digest.digest("hex")]));
      files++;
    } else throw new Error("Unsupported file in stopped profile " + relative);
  }
  await inspect("");
  return { files, digest: hash.digest("hex") };
}

const destination = action === "backup" ? backup : profile;
if (existsSync(destination)) throw new Error("Destination already exists. Choose a new location.");
const temp = mkdtempSync(join(dirname(destination), ".studio-staging-"));
try {
  if (action === "backup") {
    if (!existsSync(join(profile, "operational.json"))) throw new Error("Missing Studio operational state.");
    const claim = await claimProfile(profile, false);
    if (claim.kind !== "owner") throw new Error("Stop the controller before backup.");
    try {
      new SecretStore(profile, key).values();
      const copy = join(temp, "data");
      cpSync(profile, copy, { recursive: true, verbatimSymlinks: true, filter: path => path !== join(profile, ".controller.lock") });
      const manifest = { version: 1, profile, ...await inventory(copy) };
      writeFileSync(join(temp, "manifest.json"), JSON.stringify(manifest), { mode: 0o600 });
      renameSync(temp, backup);
      console.log("Backed up", manifest.files, "files. SHA-256", manifest.digest);
    } finally { claim.release(); }
  } else {
    const expected = JSON.parse(readFileSync(join(backup, "manifest.json"), "utf8"));
    if (expected.version !== 1 || expected.profile !== profile) throw new Error("Restore requires the original absolute data path.");
    const copy = join(temp, "data");
    cpSync(join(backup, "data"), copy, { recursive: true, verbatimSymlinks: true });
    const actual = await inventory(copy);
    if (actual.digest !== expected.digest || actual.files !== expected.files) throw new Error("Backup integrity check failed.");
    new SecretStore(copy, key).values();
    renameSync(copy, profile);
    console.log("Restored", actual.files, "files. SHA-256", actual.digest);
  }
} finally { rmSync(temp, { recursive: true, force: true }); }
