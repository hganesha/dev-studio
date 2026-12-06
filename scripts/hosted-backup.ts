import { createHash } from "node:crypto";
import { cpSync, createReadStream, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { claimProfile } from "../apps/control-plane/src/profile-lock.ts";
import { SecretStore } from "../packages/persistence/secrets.ts";

import { CloudStore } from "../packages/persistence/cloud-store.ts";
import { databaseProfile, PostgresPersistence } from "../packages/persistence/postgres.ts";
import { digestOf } from "../packages/common/canonical.ts";

// Profile rows and Git metadata contain absolute paths. The destination host must mount the same path.
const [action, location] = process.argv.slice(2);
if (!["backup", "restore"].includes(action) || !location || !process.env.DEVSTUDIO_DATA) {
  throw new Error("Usage: set DEVSTUDIO_DATA and an external secrets key, then run hosted-backup.ts backup|restore SNAPSHOT_DIRECTORY.");
}
const pg = process.env.DEVSTUDIO_POSTGRES_FILE;
function canonical(path: string) {
  return existsSync(path) ? realpathSync(path) : join(realpathSync(dirname(resolve(path))), basename(path));
}
const profile = canonical(process.env.DEVSTUDIO_DATA);
const backup = canonical(location);
const key = process.env.DEVSTUDIO_SECRETS_KEY_FILE;
const external = [key, pg, process.env.DEVSTUDIO_CLOUD_STORE_FILE].flatMap(path => path ? [canonical(path)] : []);
const contains = (outer: string, inner: string) => inner === outer || inner.startsWith(outer + sep);
if (contains(profile, backup) || contains(backup, profile) || external.some(path => contains(profile, path) || contains(backup, path))) {
  throw new Error("Use separate locations for profile, backup and key.");
}

const cloud = CloudStore.fromEnvironment();
const material = await cloud?.key();
if (!material && !key) throw Error("Specify an external secrets key or pinned cloud key.");
async function verifySecrets(path: string) {
  const secrets = new SecretStore(path, key, undefined, material);
  // Never let an adoption setting rewrite the source or a verified snapshot.
  await cloud?.bindSecrets(secrets, { allowMigration: false });
  secrets.values();
}
function checkDatabase(path: string) {
  if (!!pg !== databaseProfile(path)) throw Error("The profile and PostgreSQL configuration must match.");
  if (!pg) return;
  const db = new PostgresPersistence(path, pg);
  const { state, events, prompts } = db.initial;
  return { db, digest: digestOf({ state, prompts, events }) };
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
    if (!databaseProfile(profile) && !existsSync(join(profile, "operational.json"))) throw new Error("Missing Studio operational state.");
    const claim = await claimProfile(profile, false);
    if (claim.kind !== "owner") throw new Error("Stop the controller before backup.");
    let database: ReturnType<typeof checkDatabase>;
    try {
      database = checkDatabase(profile);
      await verifySecrets(profile);
      const copy = join(temp, "data");
      cpSync(profile, copy, { recursive: true, verbatimSymlinks: true, filter: path => path !== join(profile, ".controller.lock") });
      const manifest = { version: 1, profile, databaseDigest: database?.digest, ...await inventory(copy) };
      writeFileSync(join(temp, "manifest.json"), JSON.stringify(manifest), { mode: 0o600 });
      renameSync(temp, backup);
      console.log("Backed up", manifest.files, "files. SHA-256", manifest.digest);
    } finally { try { database?.db.close(); } finally { claim.release(); } }
  } else {
    const expected = JSON.parse(readFileSync(join(backup, "manifest.json"), "utf8"));
    if (expected.version !== 1 || expected.profile !== profile) throw new Error("Restore requires the original absolute data path.");
    const copy = join(temp, "data");
    cpSync(join(backup, "data"), copy, { recursive: true, verbatimSymlinks: true });
    const actual = await inventory(copy);
    if (actual.digest !== expected.digest || actual.files !== expected.files) throw new Error("Backup integrity check failed.");
    await verifySecrets(copy);
    const database = checkDatabase(copy);
    try {
      if (database?.digest !== expected.databaseDigest) throw Error("Restored database does not match this volume snapshot.");
      renameSync(copy, profile);
    } finally { database?.db.close(); }
    console.log("Restored", actual.files, "files. SHA-256", actual.digest);
  }
} finally { rmSync(temp, { recursive: true, force: true }); }
