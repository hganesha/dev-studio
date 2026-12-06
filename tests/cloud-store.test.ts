import { DATA } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CloudStore, type StoreConfig } from "../packages/persistence/cloud-store.ts";
import { SecretStore } from "../packages/persistence/secrets.ts";
import { WorkspaceObjects } from "../packages/artifact-store/workspace-objects.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { archiveWorkspace, restoreWorkspace } from "../packages/artifact-store/backup.ts";
import { checkedGit } from "../packages/common/fsutil.ts";

const version = "0123456789abcdef0123456789abcdef";
const providers = [
  { command: "aws", bucket: { provider: "aws", region: "us-west-2", bucket: "objects-private", kmsKeyId: "alias/studio" },
    ref: { provider: "aws", region: "us-west-2", name: "studio-controller", version } },
  { command: "az", bucket: { provider: "azure", bucket: "studio-private", account: "studioaccount" },
    ref: { provider: "azure", vault: "studio-vault", name: "studio-controller", version } },
  { command: "gcloud", bucket: { provider: "gcp", project: "studio-project", bucket: "objects-private",
    kmsKeyId: "projects/studio-project/locations/us/keyRings/main/cryptoKeys/studio" },
    ref: { provider: "gcp", project: "studio-project", name: "studio-controller", version: "7" } },
] as const;

const owner = { kind: "connection", id: "model-prod" } as const;
const secret = "simulated-private-value";
const master = Buffer.alloc(32, 0x2f);
function fixture({ command, bucket, ref }: typeof providers[number]) {
  const remote = new Map<string, Buffer>();
  const calls: string[][] = [];
  const cli = async (program: string, args: string[]) => {
    calls.push([program, ...args]);
    assert.equal(program, command);
    if (["secretsmanager", "keyvault", "secrets"].includes(args[0])) {
      const value = args.includes("studio-controller") ? master.toString("base64") : secret;
      return { code: 0, stdout: (command === "gcloud" ? value : JSON.stringify(value)) + "\n" };
    }
    const azure = program === "az";
    const uploading = azure ? args[2] === "upload" : args[3].includes("://");
    const key = azure ? args[args.indexOf("--name") + 1] : args[uploading ? 3 : 2];
    const file = azure ? args[args.indexOf("--file") + 1] : args[uploading ? 2 : 3];
    if (uploading) remote.set(key, readFileSync(file));
    else writeFileSync(file, remote.get(key)!);
    return { code: 0, stdout: "" };
  };
  const config: StoreConfig = { workspaces: { alpha: bucket }, key: ref,
    secrets: [{ scope: owner, name: "model-provider-key", ref: { ...ref, name: "studio-model" } },
      { scope: { kind: "runner", id: "west" }, name: "registry-token", ref: { ...ref, name: "publish" } }] };
  return { cloud: new CloudStore(config, cli), cli, calls, remote, config };
}

for (const provider of providers) {
  test(provider.command + " uploads workspace objects, verifies cold restores and refuses substitutions", async t => {
    const { cloud, calls, remote } = fixture(provider);
    const root = mkdtempSync(join(DATA, "cloud-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    let now = 100;
    const source = new WorkspaceObjects(root, () => now, cloud);
    const recovered = new WorkspaceObjects(join(root, "fresh"), () => now, cloud);
    const ref = await source.save("alpha", "checkpoint", Buffer.from("complete"), 200);
    const key = [...remote.keys()][0];
    assert.ok(key.endsWith("studio/alpha/checkpoint/200." + ref.sha256));
    assert.ok(calls[0].join(" ").includes(provider.bucket.bucket));
    if ("kmsKeyId" in provider.bucket) assert.ok(calls[0].includes(provider.bucket.kmsKeyId));
    else assert.ok(calls[0].join(" ").includes("--auth-mode login"));
    await assert.rejects(recovered.load("beta", ref), /foreign/);
    await assert.rejects(source.save("beta", "patch", Buffer.from("file"), 200), /destination/);
    await assert.rejects(cloud.copy("upload", { ...ref, sha256: "../other" }, "/tmp/unused"), /foreign/);
    assert.equal(calls.length, 1);
    remote.set(key, Buffer.from("tampered"));
    await assert.rejects(recovered.load("alpha", ref), /digest mismatch/);
    assert.deepEqual(readdirSync(join(recovered.root, "alpha", "checkpoint")), []);
    remote.set(key, Buffer.from("complete"));
    assert.equal((await recovered.load("alpha", ref)).toString(), "complete");
    now = 200;
    await assert.rejects(recovered.load("alpha", ref), /expired/);
    assert.equal(calls.length, 3);
    assert.equal(recovered.sweep(), 1);
  });

  test(provider.command + " pins a controller key, isolates owner secrets and persists revocation without values", async t => {
    const { cloud, calls, config, cli } = fixture(provider);
    const dir = mkdtempSync(join(DATA, "keys-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const key = await cloud.key();
    assert.deepEqual(key, master);
    const store = new SecretStore(dir, join(dir, "unused.key"), undefined, key);
    await cloud.bindSecrets(store);
    assert.equal(store.read(owner, "model-provider-key"), secret);
    assert.equal(store.read({ ...owner, id: "other" }, "model-provider-key"), undefined);
    assert.equal(store.resolve("registry-token", { runnerId: "west" })?.value, secret);
    assert.equal(store.resolve("registry-token", { runnerId: "east" }), undefined);
    assert.deepEqual(store.forRunner({ runnerId: "west" }), {});
    assert.ok(store.values().includes(secret));
    assert.equal(store.list(owner)[0].updatedBy, "cloud-provider");
    assert.ok(!JSON.stringify(store.list()).includes(secret));
    assert.ok(!existsSync(store.path) && !existsSync(store.keyFile));
    assert.ok(calls.every(call => call.includes(provider.ref.version) && !call.includes(secret) && !call.includes(master.toString("base64"))));
    assert.throws(() => store.set(owner, "model-provider-key", "other", "admin"), /managed/);
    assert.deepEqual(store.removeAll(owner), ["model-provider-key"]);
    assert.ok(!readFileSync(store.path, "utf8").includes(secret));
    const fresh = new SecretStore(dir, store.keyFile, undefined, key);
    await new CloudStore(config, cli).bindSecrets(fresh);
    assert.equal(fresh.read(owner, "model-provider-key"), undefined);
    assert.equal(calls.length, 4, "revoked pin must not be fetched again");
    const stale = { ...provider.ref, version: "latest" };
    assert.throws(() => new CloudStore({ ...config, key: stale }, cli), /unversioned/);
  });
}

test("object-only cold recovery restores Git history and evidence without the source profile", async t => {
  const { cloud } = fixture(providers[0]);
  const root = mkdtempSync(join(DATA, "cold-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "old");
  const repo = join(source, "repo");
  mkdirSync(repo, { recursive: true });
  const cas = new ArtifactStore(source);
  const evidence = cas.put("evidence");
  await checkedGit(repo, "init", "-q");
  for (const value of ["first", "second"]) {
    writeFileSync(join(repo, "notes"), value);
    await checkedGit(repo, "add", "notes");
    await checkedGit(repo, "-c", "user.name=test", "-c", "user.email=qa@example.test", "commit", "-qm", value);
  }
  const ref = await archiveWorkspace(new WorkspaceObjects(source, Date.now, cloud), "alpha", repo, cas, [evidence.uri], Date.now() + 60_000);
  rmSync(source, { recursive: true });
  const fresh = new WorkspaceObjects(join(root, "fresh"), Date.now, cloud);
  const destination = join(root, "restore");
  await restoreWorkspace(fresh, "alpha", ref, destination);
  assert.equal(await checkedGit(join(destination, "repo"), "show", "HEAD^:notes"), "first");
  assert.equal(new ArtifactStore(destination).get(evidence.uri)?.toString(), "evidence");
});

test("operator migration needs an explicit matching value, and provider errors are redacted", async t => {
  const { cloud, config, cli } = fixture(providers[0]);
  const dir = mkdtempSync(join(DATA, "adopt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SecretStore(dir, join(dir, "unused.key"), undefined, master);
  store.set(owner, "model-provider-key", secret, "admin");
  await assert.rejects(cloud.bindSecrets(store), /already bound/);
  config.secrets![0].adoptExisting = true;
  store.set(owner, "model-provider-key", "other", "admin");
  await assert.rejects(new CloudStore(config, cli).bindSecrets(store), /already bound/);
  assert.equal(store.read(owner, "model-provider-key"), "other");
  store.set(owner, "model-provider-key", secret, "admin");
  const before = readFileSync(store.path);
  await assert.rejects(new CloudStore(config, cli).bindSecrets(store, { allowMigration: false }), /already bound/);
  assert.deepEqual(readFileSync(store.path), before, "a backup check must not migrate source credentials");
  await new CloudStore(config, cli).bindSecrets(store);
  assert.equal(store.read(owner, "model-provider-key"), secret);
  assert.deepEqual(JSON.parse(readFileSync(store.path, "utf8")).entries, {});
  const broken = new CloudStore(config, async () => { throw new Error(secret); });
  await assert.rejects(broken.key(), (e: Error) => e.message.includes("could not") && !e.message.includes(secret));
  await assert.rejects(new CloudStore(config, async () => ({ code: 0, stdout: JSON.stringify("bad") })).key(), /32-byte/);
  assert.throws(() => new CloudStore({ workspaces: { alpha: { ...providers[2].bucket, kmsKeyId: "attempt-raw-key" } } }, cli), /encryption key/);
});

test("cloud config is opt-in, private and fail-closed", () => {
  assert.equal(CloudStore.fromEnvironment({}), undefined);
  const file = join(DATA, "cloud.json");
  const env = { DEVSTUDIO_CLOUD_STORE_FILE: file };
  writeFileSync(file, JSON.stringify({ workspaces: { alpha: providers[0].bucket } }), { mode: 0o600 });
  assert.ok(CloudStore.fromEnvironment(env));
  writeFileSync(file, "{malformed");
  assert.throws(() => CloudStore.fromEnvironment(env), /Could not read/);
  if (process.platform !== "win32") {
    chmodSync(file, 0o644);
    assert.throws(() => CloudStore.fromEnvironment(env), /private/);
  }
});
