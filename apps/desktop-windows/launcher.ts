import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs, promisify } from "node:util";
import { openProfile, type LocalSession } from "../../packages/desktop-host/startup.ts";
import { confirmForwarding, listDistros, readManifest, selectDistro, WindowsHost, windowsWsl } from "./wsl.ts";

const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");

async function browse(origin: string) {
  const child = spawn(join(system32, "rundll32.exe"), ["url.dll,FileProtocolHandler", origin], { detached: true, stdio: "ignore" });
  await new Promise<void>((ok, fail) => { child.once("spawn", ok); child.once("error", fail); });
  child.unref();
}

async function chooseFolder() {
  const script = `Add-Type -AssemblyName System.Windows.Forms; $f = New-Object Windows.Forms.FolderBrowserDialog;
    if ($f.ShowDialog() -eq 'OK') { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); [Console]::Write($f.SelectedPath) }`;
  return (await promisify(execFile)(join(system32, "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-STA", "-Command", script], { windowsHide: true })).stdout;
}

async function register(host: WindowsHost, session: LocalSession, path: string) {
  const canonical = await host.resolveRepositoryPath(path);
  // The backend receives the canonical path in its Linux namespace.
  await confirmForwarding(session);
  const response = await fetch(session.api + "/repositories/register", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: canonical }), redirect: "error", signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`Studio could not register the directory (HTTP ${response.status}).`);
}

async function main() {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("This launcher runs on Windows 11 x64.");
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    distro: { type: "string" }, origin: { type: "string" }, repo: { type: "string" }, "no-open": { type: "boolean" },
  } });
  const interactive = Boolean(process.stdin.isTTY);
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (text: string) => (await prompt.question(text)).trim();
  async function hosted() {
    const origin = values.origin ?? (interactive ? await ask("Team Studio HTTPS origin: ") : "");
    const session = await openProfile({ mode: "hosted", origin }, {
      async startOrAttach() { throw new Error("Expected hosted mode."); },
    });
    console.log(session.origin);
    if (!values["no-open"]) await browse(session.origin);
  }
  let current: LocalSession | undefined;
  try {
    let mode = positionals[0];
    if (!mode && interactive) mode = /^h/i.test(await ask("Run locally [L] or open a team Studio [H]? ")) ? "hosted" : "local";
    if (positionals.length > 1 || !["local", "hosted", "doctor"].includes(mode)) {
      throw new Error("Use local [--distro NAME] [--repo PATH], doctor [--distro NAME], or hosted --origin URL.");
    }
    if (mode === "hosted") { await hosted(); return; }
    const stateFile = join(process.env.LOCALAPPDATA!, "Dev Studio", "launcher.json");
    let remembered: string | undefined;
    try { remembered = JSON.parse(await readFile(stateFile, "utf8")).distro; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Could not read " + stateFile); }
    const wsl = windowsWsl();
    let listed;
    try { listed = await listDistros(wsl); }
    catch { throw new Error("Cannot access WSL2. Run wsl --install -d Ubuntu and complete distro setup, or open a hosted Studio."); }
    let choice = values.distro ?? remembered;
    if (!choice && interactive && listed.filter(d => d.version === 2 && !/^docker-desktop/i.test(d.name)).length > 1) {
      console.log(listed.filter(d => d.version === 2 && !/^docker-desktop/i.test(d.name)).map(d => d.name).join("\n"));
      choice = await ask("Distribution name: ");
    }
    const distro = selectDistro(listed, choice);
    const resources = dirname(process.execPath); // bundled Windows node.exe lives next to the installer payload
    const host = new WindowsHost(wsl, distro.name, join(resources, "backend.tar.gz"), await readManifest(join(resources, "backend.sha256")));
    const { docker } = await host.inspect();
    const identity = await host.credentialReference("github");
    console.log(`WSL2 ${distro.name} (${distro.running ? "running" : "started on demand"}). Docker ${docker ? "ready" : "unavailable"}. GitHub CLI in this distro ${identity ? "signed in" : "requires sign-in"}.`);
    if (mode === "doctor") return;
    await mkdir(dirname(stateFile), { recursive: true });
    const tmp = stateFile + "." + randomUUID();
    await writeFile(tmp, JSON.stringify({ distro: distro.name }));
    await rename(tmp, stateFile);
    current = await host.startOrAttach({ mode: "local", dataDir: await host.profileDirectory(), port: 0 });
    await confirmForwarding(current);
    if (values.repo) await register(host, current, values.repo);
    console.log(`Studio ${current.origin}\nCLI API ${current.api}`);
    if (!values["no-open"]) await browse(current.origin);
    if (interactive) {
      for (;;) {
        const reply = await ask(`[F] Add a repository folder, [Q] ${current.shutdown ? "stop Studio and quit" : "quit launcher"}: `);
        if (/^f/i.test(reply)) {
          const path = await chooseFolder();
          if (path) {
            try { await register(host, current, path); console.log("Repository registered."); }
            catch (e) { console.error((e as Error).message); }
          }
        } else if (/^q/i.test(reply)) {
          try { await current.shutdown?.(); return; } catch (e) { console.error((e as Error).message); }
        }
      }
    }
    // In shell automation the owning process stays up; closing its pipe lets the backend drain.
    if (current.shutdown) {
      const session = current;
      process.on("SIGINT", () => { void session.shutdown!().catch(e => console.error(e.message)); });
    }
  } catch (e) {
    await current?.shutdown?.().catch(() => {});
    if (!interactive) throw e;
    console.error((e as Error).message);
    if (/^h/i.test(await ask("[H] Open hosted Studio, or press Enter to exit: "))) await hosted();
    else process.exitCode = 1;
  } finally { prompt.close(); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
