import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { win32 } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { STARTUP_VERSION, type DesktopHost, type LocalProfile, type LocalSession } from "../../packages/desktop-host/startup.ts";

export interface Distro { name: string; version: number; running: boolean }
export type WslResult = { code: number; stdout: Buffer; stderr: Buffer };
export interface Wsl {
  run(args: string[], inputFile?: string): Promise<WslResult>;
  start(args: string[]): ChildProcessWithoutNullStreams;
}

function decode(output: Buffer) {
  // List output from wsl.exe can be UTF-16LE even when its handles are redirected.
  const text = output.includes(0) || output[0] === 0xff ? output.toString("utf16le") : output.toString("utf8");
  return text.replace(/^\uFEFF/, "").replace(/[\r\n]+$/, "");
}

export function windowsProcessEnvironment(input: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Credentials exported in PowerShell must not be treated as distro credentials.
  return Object.fromEntries(Object.entries(input).filter(([key]) =>
    ["systemroot", "windir", "temp", "tmp", "userprofile", "localappdata", "appdata", "systemdrive", "username"].includes(key.toLowerCase())));
}

export function windowsWsl(): Wsl {
  const executable = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "wsl.exe");
  const start = (args: string[]) => spawn(executable, args, {
    windowsHide: true, stdio: "pipe", env: windowsProcessEnvironment(process.env),
  });
  return { start, async run(args, inputFile) {
    const child = start(args);
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    child.stdout.on("data", (b: Buffer) => stdout.push(b));
    child.stderr.on("data", (b: Buffer) => stderr.push(b));
    const done = new Promise<number>((ok, fail) => {
      child.once("error", fail);
      child.once("close", code => ok(code ?? 1));
    });
    // A failed distro command may close its input before the archive finishes.
    const input = inputFile ? pipeline(createReadStream(inputFile), child.stdin) : Promise.resolve(child.stdin.end());
    const timer = setTimeout(() => child.kill(), inputFile ? 240_000 : 25_000);
    try {
      const [code] = await Promise.all([done, input]);
      return { code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
    } finally { clearTimeout(timer); }
  } };
}

function names(output: Buffer) { return decode(output).split(/\r?\n/).map(s => s.trim()).filter(Boolean); }

export async function listDistros(wsl: Wsl): Promise<Distro[]> {
  const [all, verbose, live] = await Promise.all([["--list", "--quiet"], ["--list", "--verbose"], ["--list", "--running", "--quiet"]].map(args => wsl.run(args)));
  if (all.code || verbose.code) throw new Error("WSL could not list distributions. Run wsl --status and wsl --install -d Ubuntu, or choose hosted Studio.");
  const installed = names(all.stdout).sort((a, b) => b.length - a.length);
  const running = live.code ? [] : names(live.stdout);
  const versions = new Map<string, number>();
  for (const line of names(verbose.stdout)) {
    const row = line.replace(/^\*\s*/, "");
    const name = installed.find(name => row.startsWith(name) && /^\s/.test(row.slice(name.length)));
    const version = row.match(/\s([12])$/);
    if (name && version) versions.set(name, Number(version[1]));
  }
  return installed.map(name => ({ name, version: versions.get(name) ?? 0, running: running.includes(name) }));
}

export function selectDistro(distros: Distro[], requested?: string) {
  const available = distros.filter(d => d.version === 2 && !/^docker-desktop(?:-data)?$/i.test(d.name));
  if (requested) {
    const found = available.find(d => d.name.toLowerCase() === requested.toLowerCase());
    if (!found) throw new Error(`Choose an installed WSL2 user distribution. "${requested}" is unavailable. Check wsl -l -v.`);
    return found;
  }
  if (available.length === 1) return available[0];
  throw new Error(available.length ? "Select a distribution with --distro. Choices: " + available.map(d => d.name).join(", ") :
    "Install a WSL2 user distribution with wsl --install -d Ubuntu, then run Git inside it, or choose hosted Studio.");
}

export function repositoryPath(path: string, distro: string) {
  if (!path || /[\x00-\x1f]/.test(path)) throw new Error("Choose an absolute repository directory.");
  if (path.startsWith("\\\\") || path.startsWith("//")) {
    const parts = path.replaceAll("\\", "/").slice(2).split("/");
    if (!["wsl$", "wsl.localhost"].includes(parts[0].toLowerCase()) || parts[1]?.toLowerCase() !== distro.toLowerCase() ||
        !parts.slice(2).filter(Boolean).length || parts.includes("..")) throw new Error("Choose a checkout in the selected WSL distribution or on a local drive.");
    return { kind: "linux", path: "/" + parts.slice(2).join("/") };
  }
  if (/^[a-z]:[\\/]/i.test(path)) return { kind: "drive", path };
  if (path.startsWith("/")) return { kind: "linux", path };
  throw new Error("Choose a drive path, a Linux absolute path or a selected-distro UNC path.");
}

// Named operations run in the default Linux user's context. Windows PATH entries
// and Windows credential variables propagated by WSLENV stay out of this process.
export const linuxEnvironment = `set -eu
test "$(id -u)" != 0 || { echo 'Set a non-root default user for this distribution.' >&2; exit 1; }
export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.volta/bin:$HOME/.local/share/pnpm:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
umask 077
`;

export function distroCommand(distro: string, script: string, ...args: string[]) {
  return ["--distribution", distro, "--cd", "~", "--exec", "/bin/sh", "-c", linuxEnvironment + script, "devstudio", ...args];
}

export const installArchive = `
root="$HOME/.local/share/devstudio/backends"
mkdir -p "$root"
stage=$(mktemp -d "$root/.install.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
cat > "$stage/archive"
printf '%s  %s\\n' "$1" "$stage/archive" | sha256sum -c - >/dev/null
mkdir "$stage/app"
tar -xzf "$stage/archive" -C "$stage/app"
"$stage/app/bin/node" --version >/dev/null
test -f "$stage/app/apps/desktop-windows/backend.ts"
if ! mv -T "$stage/app" "$root/$1" 2>/dev/null; then
  test -x "$root/$1/bin/node" && test -f "$root/$1/apps/desktop-windows/backend.ts"
fi`;

type Exec = (script: string, ...args: string[]) => Promise<string>;
export async function startWslSession(child: ChildProcessWithoutNullStreams, local: LocalProfile): Promise<LocalSession> {
  const lines = createInterface({ input: child.stdout });
  let tail = "";
  child.stderr.on("data", data => { tail = (tail + data.toString()).slice(-2000); });
  child.stdin.on("error", () => { /* Backend exit is reported by close. */ });
  const exited = new Promise<void>((ok, fail) => { child.once("error", fail); child.once("close", () => ok()); });
  const iterator = lines[Symbol.asyncIterator]();
  const read = async (timeout: number) => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        iterator.next(),
        exited.then(() => { throw new Error(tail.trim() || "The WSL backend closed."); }),
        new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error("The WSL backend timed out.")), timeout); }),
      ]);
      if (result.done) throw new Error(tail.trim() || "Missing WSL backend response.");
      return JSON.parse(result.value);
    } finally { clearTimeout(timer); }
  };
  try {
    const receipt: LocalSession = await read(90_000);
    const url = new URL(receipt.origin);
    if (receipt.mode !== local.mode || !["started", "attached"].includes(receipt.ownership) || receipt.ready?.version !== STARTUP_VERSION ||
        receipt.ready.status !== "ready" || receipt.ready.backend.os !== "linux" || receipt.ready.backend.arch !== "amd64" || !receipt.ready.instanceId ||
        url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.origin !== receipt.origin || receipt.api !== url.origin + "/api") {
      throw new Error("WSL returned an incompatible Studio endpoint.");
    }
    if (receipt.ownership === "attached") { child.stdin.end(); return receipt; }
    let stopping: Promise<void> | undefined;
    async function requestStop() {
      child.stdin.write("shutdown\n");
      const reply = await read(20_000);
      if (reply.state !== "stopped") throw new Error("Finish or cancel active work, then stop Dev Studio again.");
      child.stdin.end();
      await exited;
    }
    return { ...receipt, shutdown() {
      return stopping ??= requestStop().catch(error => { stopping = undefined; throw error; });
    } };
  } catch (e) { child.stdin.end(); throw e; }
}

export class WindowsHost implements DesktopHost {
  constructor(private wsl: Wsl, readonly distro: string, private bundle: string, private digest: string) {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("The installed backend manifest is invalid.");
  }

  private exec: Exec = async (script, ...args) => {
    const result = await this.wsl.run(distroCommand(this.distro, script, ...args));
    if (result.code) throw new Error(decode(result.stderr) || `WSL command failed in ${this.distro}.`);
    return decode(result.stdout);
  };

  async inspect() {
    return JSON.parse(await this.exec(`
test "$(uname -m)" = x86_64 || { echo 'Select an x64 Linux distribution.' >&2; exit 1; }
case "$(stat -f -c %T "$HOME")" in 9p|drvfs|cifs) echo 'Keep the WSL user home on the Linux filesystem.' >&2; exit 1;; esac
command -v git >/dev/null || { echo 'Install Git inside the selected WSL distribution.' >&2; exit 1; }
docker=false
if command -v docker >/dev/null && timeout 5 docker info >/dev/null 2>&1; then docker=true; fi
printf '{"docker":%s}\\n' "$docker"`)) as { docker: boolean };
  }

  async profileDirectory() { return this.exec('printf "%s/.local/share/devstudio/profile" "$HOME"'); }

  async startOrAttach(profile: LocalProfile) {
    const present = await this.exec('if test -x "$HOME/.local/share/devstudio/backends/$1/bin/node"; then printf yes; fi', this.digest);
    if (present !== "yes") {
      const result = await this.wsl.run(distroCommand(this.distro, installArchive, this.digest), this.bundle);
      if (result.code) throw new Error(decode(result.stderr) || "Could not install the Linux backend into the selected distribution.");
    }
    const args = distroCommand(this.distro, `
root="$HOME/.local/share/devstudio/backends/$1"
cd "$root"
export PATH="$root/bin:$PATH" DEVSTUDIO_FOLDER_ROOT="$HOME"
exec "$root/bin/node" --import tsx apps/desktop-windows/backend.ts "$2" "$3"`,
      this.digest, profile.dataDir, String(profile.port ?? 0));
    return startWslSession(this.wsl.start(args), profile);
  }

  async resolveRepositoryPath(selectedPath: string) {
    const { kind, path } = repositoryPath(selectedPath, this.distro);
    return this.exec(`path="$2"
if test "$1" = drive; then path=$(wslpath -a -u "$2"); fi
test -d "$path" || { echo 'Repository directory is unavailable in the selected distribution.' >&2; exit 1; }
realpath -e -- "$path"`, kind, path);
  }

  async credentialReference(name: string) {
    if (name !== "github") return undefined;
    const ok = await this.exec('if command -v gh >/dev/null && gh auth status --hostname github.com >/dev/null 2>&1; then printf yes; fi');
    return ok === "yes" ? `wsl://${encodeURIComponent(this.distro)}/gh/github.com` : undefined;
  }
}

export async function confirmForwarding(session: LocalSession, timeout = 10_000) {
  const end = Date.now() + timeout;
  do {
    try {
      const response = await fetch(session.api + "/startup", { redirect: "error", signal: AbortSignal.timeout(1200) });
      if (response.ok && (await response.json()).instanceId === session.ready.instanceId) return;
    } catch { /* WSL localhost forwarding may still be starting. */ }
    await delay(150);
  } while (Date.now() < end);
  throw new Error("Windows could not reach this Studio instance. Check WSL localhost forwarding and retry.");
}

export const readManifest = async (path: string) => (await readFile(path, "utf8")).trim();
