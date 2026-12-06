import { privateDirectory, windowsEnv, windowsProbe } from "../runtime-native/windows.ts";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import os, { homedir, release, tmpdir } from "node:os";
import type { HarnessId, HarnessIntegrationId, ModelProvider, RuntimeHandle } from "../../packages/contracts/index.ts";
import { run } from "../../packages/common/fsutil.ts";
import { runtimeCommand } from "../../packages/verification-engine/runtime.ts";
import { scrubSecrets } from "../../packages/persistence/secrets.ts";

import { credentialVariables, isAgent, validRunnerSource, type CredentialAgent } from "../../packages/contracts/runner-credentials.ts";
export { credentialVariables };
const loginFiles = {
  codex: ".codex/auth.json", claude: ".claude/.credentials.json", pi: ".pi/agent/auth.json", opencode: ".local/share/opencode/auth.json",
};
export const credentialSources = (id: CredentialAgent) => ({ id, credentialEnv: credentialVariables[id], credentialFiles: [loginFiles[id]] });
/**
 * model-broker: the integrations that take a provider base URL, so Studio's model proxy can sign their requests with a model
 * connection's key: Claude Code reads `ANTHROPIC_BASE_URL`, and Codex (exec and App Server) takes a `model_providers` entry
 * with its own `base_url`. A harness is brokered only when every integration Studio can launch for it is listed here.
 */
export const MODEL_BROKER_INTEGRATIONS: Partial<Record<HarnessId, readonly HarnessIntegrationId[]>> = {
  claude: ["claude.cli", "claude.acp"], codex: ["codex.exec", "codex.app-server"],
};
/** model-broker: the provider each brokered harness speaks to. */
export const MODEL_BROKER_PROVIDER: Partial<Record<HarnessId, ModelProvider>> = { claude: "anthropic", codex: "openai" };
/** model-broker: what a brokered harness sends as its key. The proxy drops it and adds the connection's key. */
export const MODEL_BROKER_PLACEHOLDER = "studio-model-proxy";

/** model-broker: a run whose model requests Studio's proxy signs carries a placeholder, never a key of the runner's own. */
function brokerCredential(cfg: Sources, broker: NonNullable<RuntimeHandle["modelBroker"]>, label: string): Choice {
  if (MODEL_BROKER_PROVIDER[cfg.id] !== broker.provider) return absent(`${label}: Studio's model proxy signs ${broker.provider} requests, which ${cfg.id} does not make`);
  const detail = `${label}: model requests signed by Studio's model proxy with connection ${broker.connectionId}`;
  // Codex reads the base URL from its launch arguments (codexBrokerArgs); the variable is the provider's `env_key`
  if (cfg.id === "codex") return { ok: true, detail, env: { OPENAI_API_KEY: MODEL_BROKER_PLACEHOLDER }, secrets: [] };
  return { ok: true, detail, env: { ANTHROPIC_BASE_URL: broker.baseUrl, ANTHROPIC_API_KEY: MODEL_BROKER_PLACEHOLDER }, secrets: [] };
}

function isDistro(env: NodeJS.ProcessEnv) {
  return Boolean(env.WSL_DISTRO_NAME) || (process.platform === "linux" && /microsoft/i.test(release()));
}
export function runnerCredentialHome(env: NodeJS.ProcessEnv, accountHome = os.userInfo().homedir) {
  return isDistro(env) ? accountHome : env.HOME ?? homedir();
}
const selectionFile = ".config/devstudio/harness-credentials.json";
function readLocalSelection(home: string, harness: HarnessId) {
  let fd: number;
  try { fd = openSync(join(home, selectionFile), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return; throw err; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 8192) throw Error();
    const entries: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw Error();
    for (const [id, value] of Object.entries(entries)) {
      if (!Object.hasOwn(credentialVariables, id) || typeof value !== "string") throw Error();
      const variables = credentialVariables[id as keyof typeof credentialVariables];
      const allowed = value === "login" || (value.startsWith("env:") && variables.includes(value.slice(4))) ||
        (["pi", "opencode"].includes(id) && /^login:[a-z0-9][a-z0-9-]{0,63}$/.test(value)) ||
        (id === "claude" && value === "login:keychain");
      if (!allowed) throw Error();
    }
    return (entries as Record<string, string>)[harness];
  } finally { closeSync(fd); }
}

interface Sources { id: HarnessId; credentialEnv: string[]; credentialFiles: string[] }
export type Choice = { ok: false; detail: string } | {
  ok: true; detail: string; env: Record<string, string>; file?: { name: string; contents: string }; secrets: string[];
};
const absent = (detail: string): Choice => ({ ok: false, detail });
const valid = (s: unknown): s is string => typeof s === "string" && s.length >= 4 && !/[\s\0]/.test(s);
const asObject = (v: unknown): Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v) ? v : {};
// Resolve once for this attempt. No selected value enters the runtime handle, a job payload or process.env.
const selections = new WeakMap<RuntimeHandle, { agent: CredentialAgent; choice: Choice }>();
export function selectForAttempt(runtime: RuntimeHandle, agent: CredentialAgent, choice: Choice) {
  if (selections.has(runtime) || attempts.get(runtime)?.choice) throw Error("This attempt already has a credential.");
  selections.set(runtime, { agent, choice });
}

export function runnerChoice(agent: CredentialAgent, source: string, runtime: "native" | "docker", key?: { variable: string; value: string }): Choice {
  if (!isAgent(agent) || !validRunnerSource(agent, source, runtime === "docker", process.platform === "darwin")) {
    return absent("Unsupported credential source on this runner.");
  }
  const env = source === "auto" ? process.env : { ...process.env, [`DEVSTUDIO_${agent.toUpperCase()}_CREDENTIAL`]: source };
  if (key) {
    if (runtime !== "native" || source !== "env:" + key.variable) return absent("Invalid native API key selection.");
    env[key.variable] = key.value;
  }
  return selectCredential(credentialSources(agent), { runtime } as RuntimeHandle, env);
}

/** Check the input offline. Only the provider access test contacts a model provider. */
export async function checkRunnerCredential(agent: CredentialAgent, source: string, runtime: "native" | "docker", choice = runnerChoice(agent, source, runtime)) {
  if (!choice.ok) return { ok: false, detail: choice.detail };
  if (runtime === "native" && (await discoverHarnessCommand(agent, ["--version"])).code !== 0) {
    return { ok: false, detail: "The agent CLI is missing or could not start on this runner." };
  }
  return { ok: true, detail: runtime === "docker" ? "Credential available. Studio checks the image at dispatch." : "CLI available and credential readable." };
}

const attempts = new WeakMap<RuntimeHandle, { home?: string; choice?: Choice; harness?: HarnessId; privateValues?: string[] }>();

let swept = false;

/** Separate from the source, checkpoint, verification HOME and retained data directory. */
export function createHarnessHome(runtime: RuntimeHandle) {
  if (!swept) {
    swept = true;
    for (const name of readdirSync(tmpdir())) {
      const owner = /^devstudio-agent-(\d+)-[A-Za-z0-9]{6}$/.exec(name);
      if (!owner) continue;
      try { process.kill(Number(owner[1]), 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
        const path = join(tmpdir(), name);
        try {
          const stat = lstatSync(path);
          if (stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0) rmSync(path, { recursive: true, force: true });
        } catch { /* another worker cleaned the same stale home */ }
      }
    }
  }
  const home = mkdtempSync(join(tmpdir(), `devstudio-agent-${process.pid}-`));
  if (process.platform === "win32") {
    try { privateDirectory(home); }
    catch (err) { rmSync(home, { recursive: true, force: true }); throw err; }
  }
  mkdirSync(join(home, "tmp"), { mode: 0o700 });
  attempts.set(runtime, { home });
  return home;
}
export const harnessHome = (runtime: RuntimeHandle) => attempts.get(runtime)?.home;
export function releaseHarnessCredentials(runtime: RuntimeHandle) {
  const home = harnessHome(runtime);
  attempts.delete(runtime);
  selections.delete(runtime);
  if (home) rmSync(home, { recursive: true, force: true });
}
/** Also guard the attempt-only transport configuration, including on credential-free fixture runs. */
export function protectLaunchValues(runtime: RuntimeHandle, values: string[]) {
  const attempt = attempts.get(runtime);
  if (!attempt && runtime.runtime !== "docker") throw new Error("Private launch values require a runtime-bound harness home");
  attempts.set(runtime, { ...attempt, privateValues: values });
}
export function launchSecrets(runtime: RuntimeHandle) {
  const attempt = attempts.get(runtime);
  return [...(attempt?.choice?.ok ? attempt.choice.secrets : []), ...(attempt?.privateValues ?? [])];
}
export function harnessRedactor(runtime: RuntimeHandle) {
  const values = launchSecrets(runtime);
  return (text: string) => scrubSecrets(text, values);
}
export function credentialGuard(runtime: RuntimeHandle) {
  const values = launchSecrets(runtime);
  return (text: string) => {
    if (values.some(value => text.includes(value))) throw Error("harness output contains the selected credential");
  };
}

export function boundStatus(cfg: Sources, runtime?: RuntimeHandle) {
  const attempt = runtime && attempts.get(runtime);
  const choice = attempt?.harness === cfg.id && attempt.choice ? attempt.choice : selectCredential(cfg, runtime);
  return { ok: choice.ok, detail: choice.detail };
}

/** Host capability discovery precedes assignment of a credential or a workspace. Scope version/help processes too. */
export async function discoverHarnessCommand(command: string, args: string[]) {
  const home = mkdtempSync(join(tmpdir(), "devstudio-harness-probe-"));
  try {
    if (process.platform === "win32") return await windowsProbe(command, args, home);
    const env: NodeJS.ProcessEnv = { HOME: home, TMPDIR: home, CI: "1", PATH: process.env.PATH, LANG: process.env.LANG };
    return await run(command, args, { cwd: home, env, timeoutMs: 8000 });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

/** Read only the selected runner-owned credential. The selection itself can never name a path or command. */
export function selectCredential(cfg: Sources, runtime?: RuntimeHandle, env = process.env, userHome = runnerCredentialHome(env)): Choice {
  let option = env[`DEVSTUDIO_${cfg.id.toUpperCase()}_CREDENTIAL`];
  const kind = runtime?.executionRuntime ?? runtime?.runtime ?? "native";
  const label = `${cfg.id} on ${kind}`;
  if (runtime?.runtime === "remote") return absent(`${label}: query credentials on the executing runner`);
  if (runtime?.modelBroker) return brokerCredential(cfg, runtime.modelBroker, label); // model-broker
  const selected = runtime && selections.get(runtime);
  if (selected) return selected.agent === cfg.id ? selected.choice : absent("Credential belongs to another agent.");
  if (option === undefined && kind === "native") {
    try { option = readLocalSelection(userHome, cfg.id); }
    catch { return absent(`${label}: invalid credential selection file at ~/${selectionFile}`); }
  }
  if (option === "") return absent(`${label}: invalid credential selection`);
  const configured = option?.startsWith("env:") ? option.slice(4) : !option ? cfg.credentialEnv.find(n => env[n] && !(cfg.id === "claude" && n === "OPENROUTER_API_KEY")) : undefined;
  if (configured !== undefined) return environmentCredential(cfg, configured, kind, env, label);
  return nativeCredential(cfg, option, kind, userHome, label);
}

function environmentCredential(cfg: Sources, configured: string, kind: string, env: NodeJS.ProcessEnv, label: string): Choice {
  if (!cfg.credentialEnv.includes(configured)) return absent(`${label}: unsupported credential variable`);
  const value = env[configured];
  if (!valid(value)) return absent(`${label}: selected ${configured} is missing`);
  if (cfg.id === "claude" && configured === "OPENROUTER_API_KEY") {
    if (kind !== "native") return absent(`${label}: OpenRouter is available for native launches only`);
    return { ok: true, detail: `${label}: ${configured} configured`, env: {
      ANTHROPIC_AUTH_TOKEN: value, ANTHROPIC_BASE_URL: "https://openrouter.ai/api", ANTHROPIC_API_KEY: "",
    }, secrets: [value] };
  }
  if (cfg.id === "codex" && kind === "native") {
    // The App Server and exec both read the conventional private login file.
    return { ok: true, detail: `${label}: ${configured} configured`, env: {},
      file: { name: loginFiles.codex, contents: JSON.stringify({ OPENAI_API_KEY: value }) }, secrets: [value] };
  }
  return { ok: true, detail: `${label}: ${configured} configured`, env: { [configured]: value }, secrets: [value] };
}

function nativeCredential(cfg: Sources, option: string | undefined, kind: string, userHome: string, label: string): Choice {
  if (option && !/^login(?::[a-z0-9][a-z0-9-]{0,63})?$/.test(option)) return absent(`${label}: invalid credential selection`);
  if (kind !== "native") return absent(`${label}: select an API credential on the executing runner`);
  if (!option && cfg.id !== "codex") return absent(`${label}: select a credential or opt into the native login with login`);
  const provider = option?.split(":")[1];
  const keychain = cfg.id === "claude" && provider === "keychain";
  if (keychain && process.platform !== "darwin") return absent(`${label}: macOS Keychain unavailable in this runtime`);
  if (provider && !keychain && !["pi", "opencode"].includes(cfg.id)) return absent(`${label}: this login has no provider selector`);
  const name = cfg.credentialFiles[0];
  if (!keychain && (!name || !existsSync(join(userHome, name)))) return absent(`${label}: selected native login is missing`);
  let data: Record<string, any>;
  try {
    const text = keychain ? execFileSync("/usr/bin/security", ["find-generic-password", "-s", "Claude Code-credentials", "-a", os.userInfo().username, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }) : readFileSync(join(userHome, name), "utf8");
    data = asObject(JSON.parse(text));
  } catch { return absent(`${label}: native login cannot be read`); }
  return scopeLogin(cfg.id, name, data, provider, label);
}

function scopeLogin(id: HarnessId, name: string, data: Record<string, any>, provider: string | undefined, label: string): Choice {
  const detail = `${label}: selected native login`;
  const invalid = () => absent(`${label}: native login is invalid; sign in again`);
  const expired = () => absent(`${label}: native login expired; renew it on the executing runner`);
  if (id === "claude") {
    const token = data.claudeAiOauth;
    if (!valid(token?.accessToken)) return invalid();
    if (token.expiresAt !== undefined && !Number.isFinite(token.expiresAt)) return invalid();
    if (Number(token.expiresAt) <= Date.now()) return expired();
    return { ok: true, detail, env: { CLAUDE_CODE_OAUTH_TOKEN: token.accessToken }, secrets: [token.accessToken] };
  }
  if (id === "codex") {
    if (valid(data.OPENAI_API_KEY)) return { ok: true, detail, env: {}, file: { name, contents: JSON.stringify({ OPENAI_API_KEY: data.OPENAI_API_KEY }) }, secrets: [data.OPENAI_API_KEY] };
    const tokens = asObject(data.tokens);
    if (!valid(tokens.access_token)) return invalid();
    try {
      const expiry = JSON.parse(Buffer.from(tokens.access_token.split(".")[1], "base64url").toString()).exp;
      if (expiry && expiry * 1000 <= Date.now()) return expired();
    } catch { /* opaque access tokens have no offline expiry */ }
    const contents = JSON.stringify({ auth_mode: data.auth_mode, tokens: {
      access_token: tokens.access_token, refresh_token: tokens.refresh_token, id_token: tokens.id_token, account_id: tokens.account_id,
    }, last_refresh: data.last_refresh });
    return { ok: true, detail, env: {}, file: { name, contents }, secrets: [tokens.access_token, tokens.refresh_token, tokens.id_token].filter(valid) };
  }
  const keys = Object.keys(data);
  const selected = provider ?? (keys.length === 1 ? keys[0] : undefined);
  if (!selected || !Object.hasOwn(data, selected)) return absent(`${label}: select one available login provider with login:<provider>`);
  const record = asObject(data[selected]);
  let entry: Record<string, unknown>;
  if (record.type === "oauth" && valid(record.access)) {
    if (record.expires !== undefined && !Number.isFinite(record.expires)) return invalid();
    if (Number(record.expires) <= Date.now()) return expired();
    entry = { type: record.type, access: record.access, refresh: record.refresh, expires: record.expires };
    for (const field of ["accountId", "projectId", "enterpriseUrl"]) {
      if (valid(record[field])) entry[field] = record[field];
    }
  } else if (["api", "api_key"].includes(record.type) && valid(record.key) && !record.key.startsWith("!")) {
    entry = { type: record.type, key: record.key };
  } else return invalid();
  return { ok: true, detail, env: {}, file: { name, contents: JSON.stringify({ [selected]: entry }) },
    secrets: [entry.access, entry.refresh, entry.key].filter(valid) };
}

/** Pin a choice for preflight AND launch. Only safe metadata crosses the runner boundary. */
export function bindCredential(runtime: RuntimeHandle, cfg: Sources) {
  const attempt = attempts.get(runtime) ?? {};
  if (attempt.harness && attempt.harness !== cfg.id) return { ok: false, detail: "runtime already bound to a different harness" };
  const choice = attempt.choice ?? selectCredential(cfg, runtime);
  if (choice.ok && choice.file && !attempt.choice) {
    if (!attempt.home) return { ok: false, detail: `${cfg.id}: runtime has no private harness home` };
    const target = join(attempt.home, choice.file.name);
    try {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, choice.file.contents, { flag: "wx", mode: 0o600 });
    } catch { return { ok: false, detail: `${cfg.id}: could not stage the selected login in the private harness home` }; }
  }
  attempt.harness = cfg.id;
  attempt.choice = choice;
  attempts.set(runtime, attempt);
  return { ok: choice.ok, detail: choice.detail };
}

export function harnessLaunchEnv(runtime: RuntimeHandle): Record<string, string> {
  const attempt = attempts.get(runtime);
  if (process.platform === "win32" && runtime.runtime === "native" && attempt?.home) {
    return { ...windowsEnv(attempt.home, join(attempt.home, "tmp")), ...(attempt.choice?.ok && attempt.choice.env) };
  }
  return { ...(attempt?.home && { HOME: attempt.home, TMPDIR: join(attempt.home, "tmp") }), ...(attempt?.choice?.ok && attempt.choice.env) };
}

/** Confirm the selected input from the exact working directory and environment passed to this CLI.
 * File names and environment keys come exclusively from adapter configuration. No token is an argument or output.
 */
export async function probeCredential(runtime: RuntimeHandle, cfg: Sources) {
  const bound = bindCredential(runtime, cfg);
  if (!bound.ok) return bound;
  const choice = attempts.get(runtime)?.choice;
  if (!choice?.ok) throw Error("harness credential binding is missing");
  const command = process.platform === "win32" && runtime.runtime === "native"
    ? choice.file ? "if ((Get-Item -LiteralPath (Join-Path $env:HOME '" + choice.file.name.replaceAll("'", "''") + "')).Length -le 0) { exit 1 }"
      : "if (-not $env:" + Object.keys(choice.env)[0] + ") { exit 1 }"
    : choice.file
    ? `test -r "$HOME/${choice.file.name}" && test -s "$HOME/${choice.file.name}"`
    : `test -n "$${Object.keys(choice.env)[0]}"`;
  const result = await runtimeCommand(runtime, command, 5_000, { secretEnv: harnessLaunchEnv(runtime) });
  return result.code === 0 ? bound : { ok: false, detail: `${cfg.id} on ${runtime.runtime}: selected credential unavailable from the private harness home` };
}
