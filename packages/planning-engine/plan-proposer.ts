import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join } from "node:path";
import type { HarnessId, Initiative, Repository, RepositoryProfile, RepositorySnapshot } from "../contracts/index.ts";
import { checkedGit, run } from "../common/fsutil.ts";

/**
 * Where a decomposition comes from. The supervisor owns validation and fallback; a proposer only turns a request into
 * raw JSON text (or an already-parsed value). It must never write to the repository or to the snapshot's source checkout.
 */
export interface PlanProposerInput {
  initiative: Initiative;
  repository: Repository;
  profile: RepositoryProfile;
  snapshot: RepositorySnapshot;
  /** the snapshot's source checkout; read only */
  checkoutPath: string;
  /** every file path in the snapshot */
  paths: string[];
  /** installed and authenticated harnesses, in no particular order */
  harnesses: HarnessId[];
  /** the planning prompt, ready to send */
  prompt: string;
  timeoutMs: number;
}
export interface PlanProposal { raw: unknown; via: string }
export interface PlanProposer { propose(input: PlanProposerInput): Promise<PlanProposal> }

export function planningPrompt(i: Pick<PlanProposerInput, "initiative" | "paths"> & { workflow: string; verifyCommand?: string; maxPackages: number }): string {
  const listing = i.paths.slice(0, 300);
  return [
    "You are planning software work. Break the request below into work packages that independent coding agents can carry out.",
    "You are in a read-only checkout of the repository. Read files to understand its structure, but do not modify anything and do not run commands.",
    "",
    `Request title: ${i.initiative.title}`,
    `Request: ${i.initiative.objective}`,
    `Workflow: ${i.workflow}`,
    ...(i.verifyCommand ? [`Each package is accepted only if this command passes on a clean checkout: ${i.verifyCommand}`] : []),
    "",
    `Repository files (${i.paths.length}${i.paths.length > listing.length ? `, first ${listing.length} shown` : ""}):`,
    ...listing.map(path => `- ${path}`),
    "",
    "Rules:",
    `- Return between 1 and ${i.maxPackages} packages. Use one package when the request is a single cohesive change; split only when parts are separable.`,
    "- Ids are WP-01, WP-02, and so on.",
    '- "writable" lists the globs a package may change: repository-relative, no leading "/", no "..". Each glob must match existing files or name a new file or directory next to existing ones. Include the tests the package adds.',
    '- Keep scopes narrow and disjoint. Give shared files (package.json, index files) to one package, or make later packages depend on it.',
    '- "dependsOn" lists package ids that must be integrated first, for example when a package imports code another package creates. Leave it empty when packages are independent so they can run in parallel. No cycles.',
    '- "acceptance" is optional and may only use: no_scope_violations, tests_pass, tests_added, no_secrets_added, contracts_untouched.',
    "- Every package needs a specific title and an objective an engineer could act on without reading the others.",
    "",
    "Reply with only a JSON object, no commentary, in this shape:",
    '{"rationale":"one or two sentences on why the work is split this way","packages":[{"id":"WP-01","title":"...","objective":"...","writable":["src/example.ts","tests/example.test.ts"],"dependsOn":[],"acceptance":["tests_pass"]}]}',
  ].join("\n");
}

/** Preference when several harnesses are usable. OpenCode is not offered for planning. */
const PREFERENCE: HarnessId[] = ["pi", "claude", "codex"];
const CREDENTIAL_ENV: Partial<Record<HarnessId, string[]>> = {
  pi: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"],
  claude: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY"],
};
/** Login files a harness keeps under HOME; copied into the scratch HOME because the real HOME is not exposed. */
const CREDENTIAL_FILES: Partial<Record<HarnessId, string[]>> = {
  pi: [".pi/agent/auth.json"], claude: [".claude/.credentials.json"], codex: [".codex/auth.json"],
};
/** Plain configuration a proxied or enterprise network needs. None of these is a secret. */
const NETWORK_ENV = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
  "REQUESTS_CA_BUNDLE", "ANTHROPIC_BASE_URL", "OPENAI_BASE_URL"];
const BASE_ENV = ["PATH", "LANG", "LC_ALL", "TERM", "TZ", "USER"];

/** OS sandbox that makes the whole filesystem read-only except the scratch state directory; undefined when none is usable. */
async function sandboxLauncher(state: string): Promise<((command: string, args: string[]) => { command: string; args: string[] }) | undefined> {
  if (process.platform === "linux") {
    const wrap = (command: string, args: string[]) => ({ command: "bwrap", args: ["--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--bind", state, state, "--", command, ...args] });
    const probe = wrap("/usr/bin/true", []);
    return (await run(probe.command, probe.args)).code === 0 ? wrap : undefined;
  }
  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    const profile = `(version 1) (allow default) (deny file-write*) (allow file-write* (subpath ${JSON.stringify(state)}) (literal "/dev/null"))`;
    const wrap = (command: string, args: string[]) => ({ command: "/usr/bin/sandbox-exec", args: ["-p", profile, command, ...args] });
    const probe = wrap("/usr/bin/true", []);
    return (await run(probe.command, probe.args)).code === 0 ? wrap : undefined;
  }
  return undefined;
}

function lastJsonLineText(stdout: string, pick: (event: any) => string | undefined): string | undefined {
  let found: string | undefined;
  for (const line of stdout.split("\n")) {
    try { const text = pick(JSON.parse(line)); if (text) found = text; } catch { /* not an event line */ }
  }
  return found;
}

/** Command line and reply extraction for each harness. The prompt asks for JSON; the supervisor validates what comes back. */
function harnessCommand(harness: HarnessId, prompt: string, checkout: string, state: string, sandboxed: boolean) {
  switch (harness) {
    case "claude": return {
      args: ["-p", prompt, "--output-format", "json", "--no-session-persistence", "--permission-mode", "default", "--setting-sources", "user", "--strict-mcp-config",
        "--tools", "Read,Glob,Grep", "--allowedTools", "Read", "Glob", "Grep",
        "--disallowedTools", "Bash", "Edit", "MultiEdit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "Task"],
      reply: (stdout: string) => {
        const result = JSON.parse(stdout);
        if (result.is_error) throw new Error(String(result.result ?? "claude reported an error").slice(0, 300));
        return String(result.result ?? "");
      },
      needsSandbox: false,
    };
    case "codex": return {
      args: ["exec", "--json", ...(sandboxed ? ["--dangerously-bypass-approvals-and-sandbox"] : ["--sandbox", "read-only"]), "--skip-git-repo-check", "-C", checkout,
        "--output-last-message", join(state, "reply.txt"), prompt],
      reply: (stdout: string) => existsSync(join(state, "reply.txt")) ? readFileSync(join(state, "reply.txt"), "utf8")
        : lastJsonLineText(stdout, e => e.item?.type === "agent_message" ? e.item.text : undefined) ?? "",
      needsSandbox: false,
    };
    default: return {
      args: ["--mode", "json", "-p", prompt],
      reply: (stdout: string) => lastJsonLineText(stdout, e => e.type === "message_end" && e.message?.role === "assistant"
        ? (e.message.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("") : undefined) ?? stdout,
      // Pi has no verified read-only tool switch here, so the OS sandbox is what keeps it from writing.
      needsSandbox: true,
    };
  }
}

/**
 * Runs an installed, authenticated coding harness headless over a scratch export of the pinned snapshot. The harness gets
 * a constructed environment (no inherited credentials beyond its own), a scratch HOME, read-only tools, and where the OS
 * offers it a read-only filesystem sandbox. The source checkout is only read (`git archive`), never mounted writable.
 * `DEVSTUDIO_PLANNER_HARNESS` pins one harness, or `off` disables model planning.
 */
export class HarnessPlanProposer implements PlanProposer {
  async propose(input: PlanProposerInput): Promise<PlanProposal> {
    const pinned = process.env.DEVSTUDIO_PLANNER_HARNESS?.trim();
    if (pinned === "off") throw new Error("model planning is turned off (DEVSTUDIO_PLANNER_HARNESS=off)");
    const usable = pinned ? PREFERENCE.filter(h => h === pinned) : PREFERENCE;
    const candidates = usable.filter(h => input.harnesses.includes(h));
    if (!candidates.length) {
      throw new Error(pinned ? `the configured planning harness ${pinned} is not installed and signed in` : "no coding harness (Pi, Claude or Codex) is installed and signed in");
    }
    const root = mkdtempSync(join(tmpdir(), "devstudio-plan-"));
    try {
      const checkout = join(root, "checkout"), state = join(root, "state");
      mkdirSync(checkout); mkdirSync(join(state, "home"), { recursive: true }); mkdirSync(join(state, "tmp"));
      const archive = join(state, "snapshot.tar");
      await checkedGit(input.checkoutPath, "archive", "--format=tar", "-o", archive, input.snapshot.commitSha);
      const untar = await run("tar", ["-xf", archive, "-C", checkout]);
      if (untar.code !== 0) throw new Error("could not export the snapshot: " + untar.stderr.trim().slice(0, 200));
      rmSync(archive);
      const state$ = realpathSync(state);
      const sandbox = await sandboxLauncher(state$);
      const failures: string[] = [];
      for (const harness of candidates) {
        const command = harnessCommand(harness, input.prompt, checkout, state$, !!sandbox);
        if (command.needsSandbox && !sandbox) { failures.push(`${harness}: no read-only sandbox on this machine`); continue; }
        const env: Record<string, string> = { HOME: join(state$, "home"), TMPDIR: join(state$, "tmp"), CI: "1", GIT_TERMINAL_PROMPT: "0" };
        for (const name of [...BASE_ENV, ...NETWORK_ENV, ...CREDENTIAL_ENV[harness] ?? []]) if (process.env[name]) env[name] = process.env[name]!;
        for (const file of CREDENTIAL_FILES[harness] ?? []) {
          const from = join(homedir(), file), to = join(env.HOME, file);
          if (existsSync(from)) { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to); }
        }
        if (harness === "codex") env.CODEX_HOME = join(env.HOME, ".codex");
        const launch = sandbox ? sandbox(harness, command.args) : { command: harness, args: command.args };
        const started = Date.now();
        const result = await run(launch.command, launch.args, { cwd: checkout, env, timeoutMs: input.timeoutMs, input: "" });
        if (result.code !== 0 && Date.now() - started >= input.timeoutMs - 1000) { failures.push(`${harness} timed out after ${Math.round(input.timeoutMs / 1000)} seconds`); continue; }
        if (result.code !== 0) { failures.push(`${harness} exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(-200)}`); continue; }
        try {
          const reply = command.reply(result.stdout);
          if (!reply.trim()) throw new Error("empty reply");
          return { raw: reply, via: harness };
        } catch (error) {
          failures.push(`${harness}: ${(error as Error).message}`);
        }
      }
      throw new Error(failures.join("; "));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}
