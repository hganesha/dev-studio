import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { MacHost } from "../apps/desktop-macos/host.ts";
import { openProfile } from "../packages/desktop-host/startup.ts";
import { SecretStore } from "../packages/persistence/secrets.ts";

test("Mac host maps the chosen folder and keeps hosted selection independent of the profile key", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ds-mac-host-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const folder = join(dir, "A folder ü");
  mkdirSync(folder);
  const link = join(dir, "alias");
  symlinkSync(folder, link, "dir");
  const host = new MacHost(dir);
  assert.equal(await host.resolveRepositoryPath(link), realpathSync(folder));
  await assert.rejects(host.resolveRepositoryPath("alias"), /full path/);
  const file = join(dir, "file");
  writeFileSync(file, "x");
  await assert.rejects(host.resolveRepositoryPath(file), /folder/);
  assert.equal(await host.credentialReference("unknown"), undefined);
  assert.match((await host.credentialReference("profile-key"))!, /^keychain:\/\//);
  const team = await openProfile({ mode: "hosted", origin: "https://studio.example.com" }, host);
  assert.equal(team.mode, "hosted");
});

test("a desktop key decrypts an upgraded profile without creating a plaintext key file", t => {
  const root = mkdtempSync(join(tmpdir(), "ds-keychain-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, "profile"), fallback = join(root, "keys", "default.key");
  const key = randomBytes(32);
  const first = new SecretStore(profile, fallback, undefined, key);
  first.set({ kind: "environment", id: "local" }, "registry-token", "synthetic-value", "test");
  const next = new SecretStore(profile, fallback, undefined, key);
  assert.equal(next.resolve("registry-token", { environmentId: "local" })?.value, "synthetic-value");
  assert.equal(existsSync(fallback), false);
  assert.throws(() => new SecretStore(profile, fallback, undefined, randomBytes(31)), /32-byte/);
});
