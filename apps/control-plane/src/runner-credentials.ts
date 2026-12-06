import { spawn } from "node:child_process";
import { homedir } from "node:os";
import type { FastifyInstance } from "fastify";
import { checkRunnerCredential, runnerChoice, selectForAttempt, type Choice } from "../../../adapters/harness-common/credentials.ts";
import { newId } from "../../../packages/common/canonical.ts";
import { run } from "../../../packages/common/fsutil.ts";
import { credentialAgents, isAgent, loginCommands, validRunnerSource, type CredentialAgent, type CredentialCheck, type CredentialRunner } from "../../../packages/contracts/runner-credentials.ts";
import type { HarnessId, Initiative, RunnerRegistration, RuntimeHandle } from "../../../packages/contracts/index.ts";
import type { OperationalStore } from "../../../packages/persistence/store.ts";
import type { SecretStore } from "../../../packages/persistence/secrets.ts";
import type { EventLedger } from "../../../packages/evidence-ledger/ledger.ts";
import type { RunnerJobs } from "../../../packages/runner-transport/jobs.ts";
import { MODEL_KEY, PROVIDERS, type ModelConnectionService } from "./model-connections.ts";
import { ScopeError, type ScopeService } from "./scope.ts";
import type { Platform } from "./platform.ts";

/** A terminal owns the entire interactive flow. Never relay OAuth links, prompts, codes or terminal output via HTTP. */
export async function openLogin(agent: CredentialAgent) {
  if (!isAgent(agent)) throw new ScopeError("Unknown agent", 400);
  const command = loginCommands[agent];
  if (process.platform === "darwin") {
    // Only constant strings from loginCommands are allowed in the AppleScript.
    const result = await run("/usr/bin/osascript", ["-e", 'tell application "Terminal"', "-e", "activate", "-e",
      'do script "cd ~ && ' + command.join(" ") + '"', "-e", "end tell"], { timeoutMs: 8000 });
    return result.code === 0;
  }
  const wsl = process.env.WSL_DISTRO_NAME;
  if (!wsl && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false;
  const [binary, ...args] = wsl ? ["wt.exe", "wsl.exe", "-d", wsl, "--cd", "~", "--exec", ...command] : ["x-terminal-emulator", "-e", ...command];
  return new Promise<boolean>(resolve => {
    const env: NodeJS.ProcessEnv = {};
    for (const name of ["PATH", "HOME", "USER", "LANG", "TERM", "SHELL", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY",
      "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "WSL_INTEROP", "WSL_DISTRO_NAME"]) {
      if (process.env[name]) env[name] = process.env[name];
    }
    const child = spawn(binary, args, { cwd: homedir(), env, stdio: "ignore", detached: true });
    child.once("error", () => resolve(false));
    child.once("spawn", () => { child.unref(); resolve(true); });
  });
}

export function createRunnerCredentials(d: {
  store: OperationalStore; ledger: EventLedger; models: ModelConnectionService; scope: ScopeService; secrets: SecretStore;
  localId: string; inventory(): RunnerRegistration[]; jobs: RunnerJobs;
}) {
  const settings = (id: string) => d.store.state.settings?.runnerCredentials?.[id];
  const sourceOf = (id: string, agent: CredentialAgent) => settings(id)?.sources?.[agent] ?? "auto";
  const list = (desktop: boolean): CredentialRunner[] => d.inventory().filter(r => !r.declaredOnly).map(r => {
    const local = r.runnerId === d.localId || r.runnerId === d.localId + "-docker";
    const docker = r.runtimes[0] === "docker";
    return { id: r.runnerId, local, docker, mac: r.platform.os === "darwin", online: r.status === "ready" && !r.executionUnavailable,
      installed: credentialAgents.filter(id => r.installedComponents.some(c => c.componentId === "harness." + id)),
      canSignIn: desktop && local && !docker, revision: settings(r.runnerId)?.revision ?? 0, sources: settings(r.runnerId)?.sources ?? {} };
  }).sort((a, b) => Number(b.id === d.localId) - Number(a.id === d.localId));

  function managed(id: string, agent: CredentialAgent, source: string, task?: Initiative) {
    if (id !== d.localId || !/^connection:mc-[a-z0-9]+$/.test(source)) throw new ScopeError("Choose an available credential on this runner.", 400);
    const c = d.models.connection(source.slice("connection:".length));
    if (task && c.studioWorkspaceId !== d.scope.workspaceOfTask(task)) throw new ScopeError("This credential belongs to another workspace.", 403);
    if (c.state !== "active" || !c.key.set) throw new ScopeError("The selected key is missing or revoked. Choose another credential.", 409);
    const provider = PROVIDERS[c.provider];
    if (!provider.harnesses.includes(agent) || c.baseUrl && c.baseUrl !== provider.baseUrl) {
      throw new ScopeError("Choose a compatible provider using its default API address for native execution.", 400);
    }
    return c;
  }

  function validate(r: CredentialRunner, agent: CredentialAgent, source: unknown): asserts source is string {
    if (typeof source === "string" && source.startsWith("connection:")) managed(r.id, agent, source);
    else if (!validRunnerSource(agent, source, r.docker, r.mac)) throw new ScopeError("Unsupported credential source for this agent and runner.", 400);
  }
  function save(r: CredentialRunner, agent: CredentialAgent, source: unknown, revision: unknown, by: string) {
    validate(r, agent, source);
    if (revision !== (settings(r.id)?.revision ?? 0)) throw new ScopeError("These credentials changed. Refresh before saving.", 409);
    const sources = { ...settings(r.id)?.sources };
    if (source === "auto") delete sources[agent];
    else sources[agent] = source;
    const next = { sources, revision: (settings(r.id)?.revision ?? 0) + 1 };
    d.store.mutate(s => {
      s.settings ??= {};
      s.settings.runnerCredentials = { ...s.settings.runnerCredentials, [r.id]: next };
    });
    d.ledger.emitEvent({ eventType: "settings.runner_credential.updated", initiativeId: "-", runnerId: r.id,
      actor: { type: "human", identity: by }, payload: { agent, kind: source.split(":")[0], revision: next.revision } });
    return next;
  }
  function resolve(id: string, agent: CredentialAgent, source: string, task?: Initiative): Choice {
    const kind = id === d.localId ? "native" : "docker";
    if (!source.startsWith("connection:")) return runnerChoice(agent, source, kind);
    const c = managed(id, agent, source, task);
    const value = d.secrets.read({ kind: "connection", id: c.id }, MODEL_KEY);
    if (!value) throw new ScopeError("The selected credential is unavailable.", 409);
    const variable = c.provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
    return runnerChoice(agent, "env:" + variable, kind, { variable, value });
  }
  function localChoice(agent: HarnessId, task?: Initiative) {
    if (!isAgent(agent)) return;
    const ref = sourceOf(d.localId, agent);
    return ref === "auto" ? undefined : resolve(d.localId, agent, ref, task);
  }
  function status(agent: HarnessId) {
    try {
      const choice = localChoice(agent);
      if (choice) return { ok: choice.ok, detail: choice.detail };
    } catch { return { ok: false, detail: "Check the selected credential in Settings → Credentials." }; }
  }
  function prepare(runtime: RuntimeHandle, runnerId: string, agent: HarnessId, task: Initiative, profileConnection?: string) {
    if (!isAgent(agent) || runtime.modelBroker) return;
    const source = sourceOf(runnerId, agent);
    if (source === "auto") return;
    if (runtime.runtime === "remote") {
      if (!validRunnerSource(agent, source, runtime.executionRuntime === "docker", d.store.state.runners[runnerId]?.platform.os === "darwin")) throw new Error("Invalid remote credential selection.");
      return source;
    }
    if (source.startsWith("connection:") && (!task || runtime.runtime !== "native")) throw new Error("Saved API keys require a local native task.");
    if (source.startsWith("connection:") && profileConnection && source !== "connection:" + profileConnection) {
      throw new Error("The runner credential and the plan name different model connections. Check Settings → Credentials.");
    }
    selectForAttempt(runtime, agent, resolve(runnerId, agent, source, task));
    return source;
  }
  async function test(r: CredentialRunner, agent: CredentialAgent, source: unknown, by: string): Promise<CredentialCheck> {
    validate(r, agent, source);
    if (!r.online) throw new ScopeError("This runner is offline or unavailable for jobs.", 409);
    if (!r.local) {
      try {
        const result = await d.jobs.call(r.id, newId("RJOB"), "checkCredential", { agent, source }, 15_000);
        return result?.ok === true ? { ok: true, detail: r.docker ? "Credential available on the worker. Image checked at dispatch." : "CLI and credential available on the worker." }
          : { ok: false, detail: "Check the agent installation and selected credential on the worker." };
      } catch { return { ok: false, detail: "Could not test this worker. Check its connection and update its runner daemon." }; }
    }
    const choice = resolve(r.id, agent, source);
    const result = await checkRunnerCredential(agent, source.startsWith("connection:") ? "auto" : source, r.docker ? "docker" : "native", choice);
    if (!result.ok || !source.startsWith("connection:")) return result;
    const probe = (await d.models.probe(managed(r.id, agent, source).id, by)).probe!;
    return { ok: probe.ok, detail: probe.detail };
  }
  return { list, save, test, prepare, localChoice, status };
}

export function registerCredentialRoutes(app: FastifyInstance, p: Platform, localController: boolean) {
  const base = "/api/runner-credentials";
  const lastLogin = new Map<string, number>();
  app.get(base, async (req, reply) => {
    if (req.studioIdentity && req.studioIdentity.role !== "admin") return reply.code(403).send({ error: "Only an admin can manage runner credentials." });
    return reply.header("cache-control", "no-store").send({ runners: p.credentials.list(localController) });
  });
  for (const action of ["save", "test", "sign-in"]) {
    app.route({ method: action === "save" ? "PUT" : "POST", url: action === "save" ? base : base + "/" + action, handler: async (req, reply) => {
      const { runnerId, agent, source, revision } = (req.body ?? {}) as Record<string, unknown>;
      if (req.studioIdentity && req.studioIdentity.role !== "admin") return reply.code(403).send({ error: "Only an admin can manage runner credentials." });
      const runner = p.credentials.list(localController).find(r => r.id === runnerId);
      if (!runner || !isAgent(agent)) return reply.code(400).send({ error: "Choose a registered runner and coding agent." });
      const by = req.studioIdentity?.id ?? "studio-user";
      try {
        if (action === "save") return p.credentials.save(runner, agent, source, revision, by);
        if (action === "test") return await p.credentials.test(runner, agent, source, by);
        if (!runner.canSignIn || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.ip)) throw new ScopeError("Sign in on the executing machine.", 403);
        const now = Date.now();
        if (now - (lastLogin.get(agent) ?? 0) < 5000) throw new ScopeError("A terminal was just requested. Check your desktop.", 409);
        lastLogin.set(agent, now);
        return { opened: await openLogin(agent) };
      } catch (error) {
        if (error instanceof ScopeError) return reply.code(error.status).send({ error: error.message });
        return reply.code(400).send({ error: "Could not complete the credential operation." });
      }
    } });
  }
}
