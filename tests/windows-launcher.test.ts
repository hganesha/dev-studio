import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SecretStore } from "../packages/persistence/secrets.ts";
import { STARTUP_VERSION, openProfile, type LocalSession } from "../packages/desktop-host/startup.ts";
import { confirmForwarding, distroCommand, installArchive, listDistros, repositoryPath, selectDistro, startWslSession,
  windowsProcessEnvironment, WindowsHost, type Wsl, type WslResult } from "../apps/desktop-windows/wsl.ts";

const result = (stdout: string | Buffer, code = 0): WslResult => ({ stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), code });
const fake = (run: Wsl["run"]): Wsl => ({ run, start() { throw new Error("unexpected WSL launch"); } });

test("UTF-16 WSL inventory handles localized status, spaces, WSL1, and a stopped WSL2", async () => {
  const host = fake(async args => {
    const text = args.includes("--verbose") ? "  NOM       ETAT               VERSION\r\n* Ubuntu     En cours d'exécution   2\r\n  Ubuntu Dev   Arrêtée   2\r\n  Legacy   Arrêtée    1" :
      args.includes("--running") ? "Ubuntu" : "Ubuntu\r\nLegacy\r\nUbuntu Dev";
    return result(Buffer.from(text, "utf16le"));
  });
  const inventory = await listDistros(host);
  assert.deepEqual(selectDistro(inventory, "ubuntu dev"), { name: "Ubuntu Dev", version: 2, running: false });
  assert.equal(selectDistro(inventory, "Ubuntu").running, true);
  assert.throws(() => selectDistro(inventory), /Choices/);
  assert.throws(() => selectDistro(inventory, "Legacy"), /unavailable/);
  assert.throws(() => selectDistro([], "previously-selected"), /unavailable/);
  assert.throws(() => selectDistro([{ name: "docker-desktop", version: 2, running: true }]), /Install/);
  await assert.rejects(listDistros(fake(async () => result("", 1))), /wsl --install/);
  const hosted = await openProfile({ mode: "hosted", origin: "https://team.example.test" },
    { async startOrAttach() { throw new Error("hosted mode touched WSL"); } });
  assert.equal(hosted.origin, "https://team.example.test");
});

test("repository selection preserves Unicode and spaces, rejects foreign/relative paths, and executes in the pinned distro", async () => {
  const linux = "/home/me/a space/猫 & $q";
  assert.deepEqual(repositoryPath("\\\\wsl.localhost\\Ubuntu Dev\\home\\me\\a space\\猫 & $q", "Ubuntu Dev"), { kind: "linux", path: linux });
  for (const path of ["\\\\wsl$\\Other\\test", "\\\\server\\share\\test", "\\\\wsl$\\Ubuntu Dev\\..\\escape", "C:repo", "../repo", "a\npath"]) {
    assert.throws(() => repositoryPath(path, "Ubuntu Dev"));
  }
  const drive = "D:\\repos\\a space\\猫";
  const calls: string[][] = [];
  const host = new WindowsHost(fake(async args => { calls.push(args); return result("/custom-mount/d/repos/a space/猫\n"); }), "Ubuntu Dev", "unused", "1".repeat(64));
  assert.equal(await host.resolveRepositoryPath(drive), "/custom-mount/d/repos/a space/猫");
  assert.deepEqual(calls[0].slice(0, 7), ["--distribution", "Ubuntu Dev", "--cd", "~", "--exec", "/bin/sh", "-c"]);
  assert.deepEqual(calls[0].slice(-2), ["drive", drive]);
  assert.ok(!calls[0][7].includes(drive));
});

test("Windows environment and credential probes stay scoped to the selected Linux distro", async () => {
  assert.deepEqual(windowsProcessEnvironment({ SystemRoot: "C:\\Windows", WSLENV: "GH_TOKEN/u", GH_TOKEN: "dummy", PATH: "C:\\gh", HOME: "C:\\user" }),
    { SystemRoot: "C:\\Windows" });
  for (const [signed, expected] of [[true, "wsl://Ubuntu%20Dev/gh/github.com"], [false, undefined]] as const) {
    const h = new WindowsHost(fake(async args => { assert.equal(args[1], "Ubuntu Dev"); assert.match(args[7], /gh auth status/);
      return result(signed ? "yes" : ""); }), "Ubuntu Dev", "", "a".repeat(64));
    assert.equal(await h.credentialReference("github"), expected);
  }
});

const ready = { version: STARTUP_VERSION, instanceId: "wsl-instance", status: "ready", backend: { os: "linux", arch: "amd64" },
  access: "loopback", capabilities: { web: true, native: true, docker: false, harnesses: ["fixture"] } } as const;
function receipt(origin: string, ownership: "started" | "attached"): LocalSession {
  return { origin, api: origin + "/api", mode: "local", ownership, ready: { ...ready, capabilities: { ...ready.capabilities, harnesses: ["fixture"] } } };
}
test("an owner can stop only its WSL child, attached launchers have no shutdown", async () => {
  const profile = { mode: "local" as const, dataDir: "/home/test", port: 0 };
  for (const ownership of ["started", "attached"] as const) {
    const r = receipt("http://127.0.0.1:1500", ownership);
    const code = `console.log(${JSON.stringify(JSON.stringify(r))}); if (${ownership === "started"}) { let busy=true;process.stdin.on("data", s => {
      if(s.toString().trim() === "shutdown") { console.log(JSON.stringify({state:busy?"busy":"stopped"})); if (!busy) process.stdin.destroy();busy=false; }
    }); }`;
    const child = spawn(process.execPath, ["-e", code], { stdio: "pipe" });
    const session = await startWslSession(child, profile);
    assert.equal(session.ownership, ownership);
    if (ownership === "started") { await assert.rejects(session.shutdown!(), /active work/); await session.shutdown!(); }
    else assert.equal(session.shutdown, undefined);
  }
});

test("loopback forwarding must reach the instance that the selected distro started", async t => {
  const server = createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ instanceId: ready.instanceId })); });
  server.listen(0, "127.0.0.1"); await once(server, "listening"); t.after(() => { server.close(); });
  const address = server.address(); assert.ok(address && typeof address === "object");
  const r = receipt("http://127.0.0.1:" + address.port, "started");
  await confirmForwarding(r, 500);
  await assert.rejects(confirmForwarding({ ...r, ready: { ...r.ready, instanceId: "other-profile" } }, 2), /localhost forwarding/);
});

test("Linux installs immutable backend versions, verifies the archive and preserves profile data", { skip: process.platform !== "linux" || process.getuid?.() === 0 }, async t => {
  const home = await mkdtemp(join(tmpdir(), "studio D2-猫")); t.after(() => rm(home, { recursive: true, force: true }));
  const source = join(home, "source");
  await mkdir(join(source, "bin"), { recursive: true }); await mkdir(join(source, "apps/desktop-windows"), { recursive: true });
  await writeFile(join(source, "bin/node"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(join(source, "apps/desktop-windows/backend.ts"), "one");
  const profile = join(home, ".local/share/devstudio/profile");
  await mkdir(profile, { recursive: true });
  const evidence = Buffer.from("retained\r\n");
  await writeFile(join(profile, "evidence"), evidence);
  const apply = (digest: string, archive: Buffer) => execFileSync("/bin/sh", distroCommand("test", installArchive, digest).slice(6),
    { env: { HOME: home, PATH: process.env.PATH }, input: archive, stdio: ["pipe", "pipe", "pipe"] });
  for (const v of ["one", "two"]) {
    await writeFile(join(source, "apps/desktop-windows/backend.ts"), v);
    const archive = execFileSync("tar", ["-czf", "-", "-C", source, "."]);
    const digest = createHash("sha256").update(archive).digest("hex");
    apply(digest, archive); apply(digest, archive);
    assert.equal(await readFile(join(home, ".local/share/devstudio/backends", digest, "apps/desktop-windows/backend.ts"), "utf8"), v);
    assert.throws(() => apply("0".repeat(64), archive));
  }
  assert.deepEqual(await readFile(join(profile, "evidence")), evidence);
});

const payload = process.env.DEVSTUDIO_WINDOWS_TEST_ARCHIVE;
test("installed Windows payload runs the D0 UI/API and restores a registered WSL checkout", { skip: !payload || process.platform !== "linux", timeout: 120_000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), "devstudio-payload-")); t.after(() => rm(home, { recursive: true, force: true }));
  const distro = "QA Ubuntu";
  const env = { HOME: home, PATH: "/usr/bin:/bin", USER: "node" };
  function start(args: string[]) {
    assert.deepEqual(args.slice(0, 5), ["--distribution", distro, "--cd", "~", "--exec"]);
    return spawn(args[5], args.slice(6), { stdio: "pipe", env, cwd: home });
  }
  // Only the Windows transport is replaced. Run the installed scripts, Node and D0 in Linux.
  const wsl: Wsl = { start, async run(args, inputFile) {
    const child = start(args), stdout: Buffer[] = [], stderr: Buffer[] = [];
    const done = once(child, "close");
    child.stdout.on("data", b => stdout.push(b)); child.stderr.on("data", b => stderr.push(b));
    child.stdin.end(inputFile ? await readFile(inputFile) : undefined);
    const [code] = await done; return { code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
  }};
  const digest = createHash("sha256").update(await readFile(payload!)).digest("hex");
  const host = new WindowsHost(wsl, distro, payload!, digest);
  assert.equal((await host.inspect()).docker, false);
  const profile = { mode: "local" as const, dataDir: await host.profileDirectory(), port: 0 };
  const first = await host.startOrAttach(profile);
  assert.equal(first.ownership, "started"); t.after(() => first.shutdown?.().catch(() => {}));
  await confirmForwarding(first);
  const html = await (await fetch(first.origin)).text(); assert.match(html, /id="root"/);
  const next = await host.startOrAttach(profile); assert.equal(next.ownership, "attached");
  assert.equal(next.ready.instanceId, first.ready.instanceId);
  const checkout = join(home, "démo 新 repo");
  await mkdir(checkout); await writeFile(join(checkout, "data.txt"), "one\r\ntwo\r\n");
  execFileSync("git", ["init", "-q", checkout]);
  const windows = "\\\\wsl.localhost\\" + distro + checkout.replaceAll("/", "\\");
  const canonical = await host.resolveRepositoryPath(windows);
  assert.equal(canonical, checkout);
  const registered = await fetch(first.api + "/repositories/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: canonical }) });
  assert.equal(registered.status, 200); assert.equal((await registered.json()).path, canonical);
  await first.shutdown!();
  const key = join(home, ".config/devstudio/secrets.key");
  const credential = "synthetic-d2-test-secret";
  new SecretStore(profile.dataDir, key).set({ kind: "runner", id: "qa" }, "registry-token", credential, "test");
  // A different gzip timestamp creates a second valid release of the same backend.
  const upgrade = await readFile(payload!);
  upgrade[4] ^= 1;
  const newBundle = join(home, "upgrade.tar.gz");
  await writeFile(newBundle, upgrade);
  const upgraded = new WindowsHost(wsl, distro, newBundle, createHash("sha256").update(upgrade).digest("hex"));
  const second = await upgraded.startOrAttach(profile);
  try {
    assert.notEqual(second.ready.instanceId, first.ready.instanceId);
    assert.equal(new SecretStore(profile.dataDir, key).resolve("registry-token", { runnerId: "qa" })?.value, credential);
    assert.ok((await (await fetch(second.api + "/repositories")).json()).some((r: { path: string }) => r.path === canonical));
    assert.equal(await readFile(join(checkout, "data.txt"), "utf8"), "one\r\ntwo\r\n");
  } finally { await second.shutdown!(); }
});
