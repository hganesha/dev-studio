import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const DATA_DIR = process.env.DEVSTUDIO_DATA ?? resolve(ROOT, ".devstudio-data");

export function ensureDir(p: string) { mkdirSync(p, { recursive: true }); return p; }
export function writeJsonAtomic(path: string, value: unknown) {
  ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, path);
}
/** Writes text through a temporary file and a rename, so a reader never sees half a file. */
export function writeFileAtomic(path: string, text: string) {
  ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}
export function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return fallback; }
}

export interface ExecResult { code: number; stdout: string; stderr: string }
export function run(cmd: string, args: string[], opts: { cwd?: string; timeoutMs?: number; input?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {}): Promise<ExecResult> {
  return new Promise((res) => {
    const child = execFile(cmd, args, { cwd: opts.cwd, signal: opts.signal, timeout: opts.timeoutMs ?? 30_000, maxBuffer: 32 * 1024 * 1024, env: opts.env ?? process.env }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as any).code === "number" ? (err as any).code : 127) : 0;
      res({ code, stdout: String(stdout), stderr: String(stderr || (err && !stdout ? err.message : "")) });
    });
    if (opts.input !== undefined) { child.stdin?.write(opts.input); child.stdin?.end(); }
  });
}
export const git = (cwd: string, ...args: string[]) => run("git", args, { cwd });
export const STAGE_ALL = ["add", "-A"];

/** Git operations whose failure invalidates the following operation. */
export async function checkedGit(cwd: string, ...args: string[]): Promise<string> {
  const result = await git(cwd, ...args);
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}
