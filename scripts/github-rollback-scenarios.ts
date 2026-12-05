/**
 * Scenario logic for `npm run github-rollback-check` (see scripts/github-rollback-check.ts for the command itself).
 *
 * Runs the real GitHubPublisher's push, publish and rollback against one GitHub repository and checks the outcome through
 * the GitHub REST API. The fetcher and git runner are injectable, so tests/github-rollback-check.test.ts runs this same
 * logic against a local stand-in for GitHub without network access.
 *
 * It only ever creates, moves or deletes branches named `devstudio/delivery/init-rbcheck<run id><a|b|c>`, refuses to start
 * when one of them already exists, and on cleanup deletes a branch only while it points at a commit this run made.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../packages/common/fsutil.ts";
import { GitHubPublisher, type PullRequestTarget } from "../packages/integration-engine/github.ts";

export type GitRunner = typeof run;
export interface CheckResult { name: string; ok: boolean; detail: string }
export interface Coordinates { owner: string; repository: string }

export interface RollbackCheckOptions extends Coordinates {
  token: string;
  /** Lower-case letters and digits; names this run's branches. */
  runId: string;
  fetcher?: typeof fetch;
  /** Runs the git commands that talk to GitHub (fetch, ls-remote, push). Local commits always use real git. */
  gitRunner?: GitRunner;
  log?: (line: string) => void;
  /** How long to wait for GitHub's API to show a change made a moment earlier (default 20 s). */
  settleMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Parent folder for the temporary local repository (default: the system temp folder). */
  workDir?: string;
}

const DELIVERY_BRANCH = /^devstudio\/delivery\/init-[a-z0-9]+$/;
const COORDINATES = /^([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)$/;
const SAFE_GIT_ENV = ["PATH", "LANG", "LC_ALL", "TZ", "SSL_CERT_FILE", "SSL_CERT_DIR"];
const COMMITTER = ["-c", "user.name=Dev Studio rollback check", "-c", "user.email=rollback-check@devstudio.local", "-c", "commit.gpgsign=false"];
export const CHECK_FOLDER = "devstudio-rollback-check";

export function newRunId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6).padEnd(4, "0")}`.toLowerCase();
}

/** The three branches of a run. Same length, so none is a prefix of another. */
export function branchNames(runId: string) {
  if (!/^[a-z0-9]{1,40}$/.test(runId)) throw new Error("run id must be lower-case letters and digits");
  const name = (scenario: string) => `devstudio/delivery/init-rbcheck${runId}${scenario}`;
  return { created: name("a"), restored: name("b"), foreign: name("c") };
}

function githubCoordinates(remote: string): Coordinates | undefined {
  const path = remote.trim().match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  return path ? { owner: path[1].toLowerCase(), repository: path[2].toLowerCase() } : undefined;
}

/**
 * Validates `--repo owner/name`. Returns the coordinates, or the reason to refuse. `projectRemotes` are the remote URLs
 * of this project's own checkout: the check never runs against them.
 */
export function checkRepositoryArgument(value: string | undefined, projectRemotes: string[]): Coordinates | string {
  if (!value) return "name the throwaway repository to use: --repo owner/name (there is no default)";
  const match = value.trim().match(COORDINATES);
  if (!match || [".", ".."].includes(match[2])) return `"${value}" is not owner/name`;
  const coordinates = { owner: match[1].toLowerCase(), repository: match[2].replace(/\.git$/i, "").toLowerCase() };
  const own = projectRemotes.map(githubCoordinates).find(c => c?.owner === coordinates.owner && c.repository === coordinates.repository);
  if (own) return `${coordinates.owner}/${coordinates.repository} is this project's own repository; use a throwaway repository instead`;
  return coordinates;
}

/** What the check will do, for the confirmation screen. */
export function describePlan({ owner, repository }: Coordinates, runId: string, workDir = tmpdir()): string[] {
  const b = branchNames(runId);
  return [
    `Repository: https://github.com/${owner}/${repository}`,
    "",
    "This check will, on that repository only:",
    `  - fetch its default branch into a temporary folder on this machine (${join(workDir, "devstudio-rollback-check-…")}) and make`,
    `    throwaway commits there, each adding one small file under ${CHECK_FOLDER}/. Nothing is merged into the default branch.`,
    `  - Scenario 1, branch ${b.created}:`,
    "      push a new branch, open a draft pull request, roll back.",
    "      Expect: the draft is closed and the branch is deleted.",
    `  - Scenario 2, branch ${b.restored}:`,
    "      push the branch at commit A (as an earlier delivery would have), move it forward to commit B, open a draft pull request, roll back.",
    "      Expect: the branch is back at A and the draft is closed.",
    `  - Scenario 3, branch ${b.foreign}:`,
    "      push the branch, open a draft pull request, then push one more commit on top as if someone else had; roll back.",
    "      Expect: the rollback refuses, and the branch and the draft are left exactly as they are.",
    "  - Afterwards, even if a scenario fails: close any draft it opened that is still open, delete those three branches",
    "    (only while they point at a commit this run made), and delete the temporary folder.",
    "",
    "It refuses to start if any of those branches already exists, and it touches no other branch.",
    "The closed draft pull requests stay in the repository's closed list: GitHub cannot delete pull requests.",
  ];
}

/** Removes the token, in every form the check sends it, from text that is about to be shown. */
export function redact(text: string, token: string) {
  if (!token) return text;
  const forms = [token, Buffer.from(`x-access-token:${token}`).toString("base64")];
  return forms.reduce((out, form) => out.split(form).join("***"), text);
}

export interface Preflight { defaultBranch: string; notes: string[] }

/** Read-only look at the repository before anything changes. Throws with the reason to stop. */
export async function preflight(options: Pick<RollbackCheckOptions, "owner" | "repository" | "token" | "fetcher">): Promise<Preflight> {
  const response = await githubApi(options)("GET", "");
  if (response.status === 404) throw new Error("GitHub says the repository does not exist or the token cannot see it");
  if (!response.ok) throw new Error(`cannot read the repository (HTTP ${response.status})`);
  const data = await response.json() as { default_branch?: string; archived?: boolean; private?: boolean; permissions?: { push?: boolean } };
  if (data.archived) throw new Error("the repository is archived, so nothing can be pushed to it");
  if (data.permissions?.push === false) throw new Error("the token's account cannot push to this repository");
  if (!data.default_branch) throw new Error("the repository has no default branch; add a first commit (for example a README) and run again");
  const notes = [`default branch: ${data.default_branch}`];
  if (data.private) notes.push("the repository is private: draft pull requests there need a paid GitHub plan; on a free plan use a public throwaway repository");
  return { defaultBranch: data.default_branch, notes };
}

function githubApi({ owner, repository, token, fetcher = fetch }: Pick<RollbackCheckOptions, "owner" | "repository" | "token" | "fetcher">) {
  return (method: string, path: string, body?: object) => fetcher(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}${path}`, {
      method, redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: {
        accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2026-03-10",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
}

const refPath = (branch: string) => branch.split("/").map(encodeURIComponent).join("/");

export function createRollbackCheck(options: RollbackCheckOptions) {
  const { owner, repository, token, runId, gitRunner = run, settleMs = 20_000, pollMs = 1_000 } = options;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const log = (line: string) => options.log?.(redact(line, token));
  const api = githubApi(options);
  const publisher = new GitHubPublisher(() => token, options.fetcher ?? fetch, gitRunner);
  const branches = branchNames(runId);
  const remote = `https://github.com/${owner}/${repository}.git`;
  const results: CheckResult[] = [];
  // everything this run created on GitHub, recorded before it is created, so cleanup knows what is ours
  const ours = new Map<string, Set<string>>();
  const pulls = new Set<number>();
  let checkout: string | undefined;
  let cleaning: Promise<string[]> | undefined;

  const check = (name: string, ok: boolean, detail = "") => {
    const result = { name, ok, detail: redact(detail, token) };
    results.push(result);
    log(`${ok ? "PASS" : "FAIL"}  ${name}${result.detail ? " — " + result.detail : ""}`);
  };
  const message = (error: unknown) => error instanceof Error ? error.message : String(error);

  // ── GitHub reads, independent of the publisher under test ──
  async function readRef(branch: string): Promise<string | undefined> {
    const response = await api("GET", `/git/ref/heads/${refPath(branch)}`); // singular `ref`: exact match only
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`could not read ${branch} (HTTP ${response.status})`);
    const sha = (await response.json() as { object?: { sha?: string } }).object?.sha;
    if (!sha) throw new Error(`GitHub returned no commit for ${branch}`);
    return sha;
  }
  async function readPull(number: number) {
    const response = await api("GET", `/pulls/${number}`);
    if (!response.ok) throw new Error(`could not read pull request #${number} (HTTP ${response.status})`);
    return await response.json() as { state?: string; draft?: boolean };
  }
  /** GitHub's API can lag a git push by a moment; wait until it shows `expected` (undefined: no branch). */
  async function settledRef(branch: string, expected: string | undefined) {
    let current = await readRef(branch);
    for (let tries = Math.ceil(settleMs / pollMs); current !== expected && tries > 0; tries--) {
      await sleep(pollMs);
      current = await readRef(branch);
    }
    return current;
  }
  const short = (sha: string | undefined) => sha ? sha.slice(0, 10) : "no branch";

  // ── local repository ──
  const local = async (args: string[], extra: { env?: NodeJS.ProcessEnv; input?: string } = {}) => {
    const result = await run("git", ["-C", checkout!, ...args], { env: { ...process.env, ...extra.env }, input: extra.input });
    if (result.code) throw new Error(`git ${args.find(a => !a.startsWith("-") && !a.includes("=")) ?? ""} failed: ${result.stderr.trim()}`);
    return result.stdout.trim();
  };
  function transportEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = Object.fromEntries(SAFE_GIT_ENV.flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
    return Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https",
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
      GIT_CONFIG_KEY_1: "http.followRedirects", GIT_CONFIG_VALUE_1: "false",
      GIT_CONFIG_KEY_2: "core.hooksPath", GIT_CONFIG_VALUE_2: "/dev/null",
    });
  }
  /** A commit on `parent` that adds one file; never checked out, never on the default branch. */
  async function commit(parent: string, label: string) {
    const env = { GIT_INDEX_FILE: join(checkout!, ".git", `rollback-check-${label}.index`) };
    await local(["read-tree", parent], { env });
    const blob = await local(["hash-object", "-w", "--stdin"], { input: `Written by npm run github-rollback-check (run ${runId}, ${label}). Safe to delete.\n` });
    await local(["update-index", "--add", "--cacheinfo", `100644,${blob},${CHECK_FOLDER}/${runId}-${label}.txt`], { env });
    const tree = await local(["write-tree"], { env });
    return local([...COMMITTER, "commit-tree", tree, "-p", parent, "-m", `Dev Studio rollback check ${runId} (${label})`]);
  }
  function track(branch: string, ...shas: string[]) {
    if (!DELIVERY_BRANCH.test(branch)) throw new Error(`refusing to touch ${branch}`);
    const set = ours.get(branch) ?? new Set<string>();
    for (const sha of shas) set.add(sha);
    ours.set(branch, set);
  }

  async function setup(): Promise<{ target: PullRequestTarget; base: string }> {
    for (const branch of Object.values(branches)) {
      if (await readRef(branch) !== undefined) throw new Error(`${branch} already exists on GitHub; this run did not create it, so it stops here`);
    }
    checkout = mkdtempSync(join(options.workDir ?? tmpdir(), "devstudio-rollback-check-"));
    await local(["init", "-q"]);
    await local(["config", "--local", "remote.origin.url", remote]);
    const target = await publisher.target(checkout);
    log(`default branch: ${target.base}; temporary folder: ${checkout}`);
    const fetched = await gitRunner("git", ["fetch", "--quiet", "--no-tags", remote, `+refs/heads/${target.base}:refs/rollback-check/base`],
      { cwd: checkout, env: transportEnv(), timeoutMs: 120_000 });
    if (fetched.code) throw new Error(`could not fetch ${target.base}; does it have a commit? ${fetched.stderr.trim()}`);
    return { target, base: await local(["rev-parse", "--verify", "refs/rollback-check/base^{commit}"]) };
  }

  /** Push a delivery branch and open its draft the way a group delivery does: push, wait until GitHub shows it, then publish. */
  async function deliver(target: PullRequestTarget, branch: string, head: string, expected?: string) {
    await publisher.push({ checkout: checkout!, target, branch, head, expected });
    const shown = await settledRef(branch, head);
    if (shown !== head) throw new Error(`GitHub still shows ${branch} at ${short(shown)} after the push of ${short(head)}`);
    const pull = await publisher.publish({ checkout: checkout!, target, branch, head, expected, title: `Dev Studio rollback check ${runId} (safe to close)` });
    pulls.add(pull.number);
    log(`      opened draft #${pull.number} on ${branch}`);
    return pull;
  }

  async function newBranch(target: PullRequestTarget, base: string) {
    const name = "1 new branch";
    const branch = branches.created;
    const head = await commit(base, "a");
    track(branch, head);
    const pull = await deliver(target, branch, head);
    check(`${name}: publish opened a new draft pull request`, pull.created === true && (await readPull(pull.number)).draft === true, `#${pull.number}`);
    await publisher.rollback({ target, branch, head, number: pull.number, created: pull.created });
    check(`${name}: rollback closed the draft`, (await readPull(pull.number)).state === "closed");
    const after = await settledRef(branch, undefined);
    check(`${name}: rollback deleted the branch`, after === undefined, after ? `still at ${short(after)}` : "");
  }

  async function movedBranch(target: PullRequestTarget, base: string) {
    const name = "2 existing branch";
    const branch = branches.restored;
    const previous = await commit(base, "b-before");
    const head = await commit(previous, "b-after");
    track(branch, previous, head);
    await publisher.push({ checkout: checkout!, target, branch, head: previous });
    const before = await settledRef(branch, previous);
    if (before !== previous) throw new Error(`GitHub still shows ${branch} at ${short(before)} after the push of ${short(previous)}`);
    const pull = await deliver(target, branch, head, previous);
    check(`${name}: publish moved the branch forward and opened a draft`, pull.created === true && await readRef(branch) === head, `#${pull.number}`);
    await publisher.rollback({ target, branch, head, number: pull.number, previous, created: pull.created });
    const after = await settledRef(branch, previous);
    check(`${name}: rollback restored the branch to its previous head`, after === previous, `expected ${short(previous)}, found ${short(after)}`);
    check(`${name}: rollback closed the draft it opened`, (await readPull(pull.number)).state === "closed");
  }

  async function foreignChange(target: PullRequestTarget, base: string) {
    const name = "3 changed by someone else";
    const branch = branches.foreign;
    const head = await commit(base, "c");
    const theirs = await commit(head, "c-someone-else");
    track(branch, head, theirs);
    const pull = await deliver(target, branch, head);
    // someone else pushes on top of the delivery after it was published
    await publisher.push({ checkout: checkout!, target, branch, head: theirs, expected: head });
    const moved = await settledRef(branch, theirs);
    if (moved !== theirs) throw new Error(`GitHub still shows ${branch} at ${short(moved)} after the other push`);
    let refusal = "";
    try { await publisher.rollback({ target, branch, head, number: pull.number, created: pull.created }); }
    catch (error) { refusal = message(error); }
    check(`${name}: rollback refused`, /changed after publication/.test(refusal), refusal || "it went ahead");
    const after = await readRef(branch);
    check(`${name}: the branch was left where the other push put it`, after === theirs, `expected ${short(theirs)}, found ${short(after)}`);
    check(`${name}: the draft was left open`, (await readPull(pull.number)).state === "open");
  }

  async function runAll(): Promise<CheckResult[]> {
    try {
      let ready: Awaited<ReturnType<typeof setup>>;
      try { ready = await setup(); }
      catch (error) { check("setup", false, message(error)); return results; }
      for (const [name, scenario] of [["1 new branch", newBranch], ["2 existing branch", movedBranch], ["3 changed by someone else", foreignChange]] as const) {
        log(`\nScenario ${name}`);
        try { await scenario(ready.target, ready.base); }
        catch (error) { check(`${name}: ran to the end`, false, message(error)); }
      }
      return results;
    } finally {
      await cleanup();
    }
  }

  /** Undo whatever this run left on GitHub and on disk. Safe to call more than once, and while a scenario is running. */
  function cleanup(): Promise<string[]> {
    return cleaning ??= (async () => {
      const problems: string[] = [];
      const attempt = async (what: string, action: () => Promise<void>) => {
        try { await action(); } catch (error) { problems.push(`${what}: ${redact(message(error), token)}`); }
      };
      for (const number of pulls) await attempt(`close draft #${number}`, async () => {
        if ((await readPull(number)).state !== "open") return;
        const closed = await api("PATCH", `/pulls/${number}`, { state: "closed" });
        if (!closed.ok) throw new Error(`HTTP ${closed.status}`);
        log(`cleanup: closed draft #${number}`);
      });
      for (const [branch, shas] of ours) await attempt(`delete ${branch}`, async () => {
        const sha = await readRef(branch);
        if (sha === undefined) return;
        if (!shas.has(sha)) throw new Error(`it points at ${short(sha)}, which this run did not make, so it was left alone`);
        const deleted = await api("DELETE", `/git/refs/heads/${refPath(branch)}`);
        if (!deleted.ok && deleted.status !== 404 && deleted.status !== 422) throw new Error(`HTTP ${deleted.status}`);
        const left = await settledRef(branch, undefined);
        if (left !== undefined) throw new Error(`it is still there (at ${short(left)}) after the delete`);
        log(`cleanup: deleted ${branch}`);
      });
      if (checkout) await attempt("remove the temporary folder", async () => rmSync(checkout!, { recursive: true, force: true }));
      for (const problem of problems) log(`cleanup problem: ${problem}`);
      return problems;
    })();
  }

  return { branches, results, run: runAll, cleanup };
}
