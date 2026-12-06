import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomBytes, randomUUID, verify, type KeyObject } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkedGit, git, run, type ExecResult } from "../packages/common/fsutil.ts";
import { waitFor } from "./helpers.ts";
import type { Platform } from "../apps/control-plane/src/platform.ts";

/** A signed-in admin, as the routes pass it. */
export const ALICE = { id: "alice", role: "admin" };
export const WEBHOOK_VALUE = "whsec_fixture_value_not_for_a_live_forge_0123";
/** wave2-B1: what a new installation grants: delivery, plus read access to Actions, Checks and Commit statuses for CI. */
export const FULL_PERMISSIONS = { metadata: "read", contents: "write", pull_requests: "write", actions: "read", checks: "read", statuses: "read" } as const;
/** An installation connected before CI visibility: delivery only. */
export const DELIVERY_ONLY = { metadata: "read", contents: "write", pull_requests: "write" } as const;
/** The signed address GitHub redirects a job log download to (fixture). */
export const LOG_HOST = "https://pipelines.actions.githubusercontent.com";

/**
 * A Studio connected to the fixture GitHub: App 4242 with installation 77 on `acme` (widgets 101, other 102) and, elsewhere,
 * installation 78 on `intruder` (201). `open()` starts another controller on the same data directory (a restart).
 */
export async function connectedStudio(dir: string, opts: { permissions?: Record<string, string>; legacyPolling?: boolean; hosted?: boolean } = {}) {
  const fx = await createGitHubFixture(join(dir, "gh"));
  await fx.addRepo(101, "acme", "widgets");
  await fx.addRepo(102, "acme", "other");
  await fx.addRepo(201, "intruder", "elsewhere");
  fx.install(77, "acme", [101, 102], opts.permissions);
  fx.install(78, "intruder", [201]);
  const keyFile = join(mkdtempSync(join(tmpdir(), "devstudio-key-")), "secrets.key");
  const { createPlatform } = await import("../apps/control-plane/src/platform.ts");
  const open = () => createPlatform({ hosted: opts.hosted, dataDir: join(dir, "data"), reconcile: false, secretsKeyFile: keyFile,
    github: { fetcher: fx.fetcher, git: fx.git, now: () => fx.clock.now, legacyPolling: opts.legacyPolling } });
  const p = await open();
  const connection = await p.github.register({ appId: fx.app.id, slug: fx.app.slug, expectedOwner: "acme", privateKey: fx.key.pem, webhookSecret: WEBHOOK_VALUE }, ALICE);
  await p.github.addInstallation(connection.id, 77, ALICE);
  return { fx, p, connection, open, keyFile };
}

/** Files under a directory whose bytes contain a value. */
export function filesContaining(dir: string, value: string): string[] {
  const out: string[] = [];
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      const info = lstatSync(path);
      if (info.isDirectory()) walk(path);
      else if (info.isFile() && readFileSync(path).includes(value)) out.push(path);
    }
  };
  walk(dir);
  return out;
}

/** Plan and run one fixture step on a repository that adds `done.txt`; returns the finished execution. */
export async function runFixtureTask(p: Platform, repositoryId: string, title = "Publish approved fixture") {
  const initiative = await p.createInitiative(title, "Add one file", [repositoryId], "feature", { test: "test -f done.txt" });
  const plan = await p.planInitiative(initiative.id);
  plan.packages[0].spec.execution.fixture = { stepDelayMs: 5, edits: [{ path: "done.txt", content: "verified" }] };
  p.approvePlan(plan.id);
  const execution = await p.engine.dispatch(plan.id, "WP-01", { harness: "fixture" });
  await waitFor(() => execution.state === "Succeeded" || execution.state === "Failed", 15_000, 20);
  assert.equal(execution.state, "Succeeded", execution.error);
  return { initiative, plan, execution };
}

/**
 * A small in-memory model of the GitHub endpoints the App path uses (fixture HTTP transport) and a Git transport that maps
 * https://github.com/<owner>/<name>.git onto local bare repositories (fixture Git transport). It checks what GitHub would
 * check: the App JWT's RS256 signature and expiry, that an installation token is live, covers the repository and grants the
 * permission, and that no credential ever appears in a Git argument. It is not the real service, and nothing here reaches it.
 */

export interface FixtureRepo { id: number; owner: string; name: string; defaultBranch: string; bare: string; private?: boolean }
export interface FixturePull { number: number; node_id: string; repoId: number; head: string; base: string; title: string; body: string; state: "open" | "closed"; draft: boolean; updatedAt?: string; merged?: boolean;
  /** wave3-B1: GitHub's `mergeable` and `mergeable_state` (default true and clean, or draft), and the merge commit once merged */
  mergeable?: boolean | null; mergeableState?: string; mergeCommitSha?: string }
/** wave3-B1: the App ID of a check producer GitHub reports on a check run (GitHub Actions is 15368 on github.com). */
export const PRODUCER_IDS: Record<string, number> = { "github-actions": 15368, "external-ci": 7001, impostor: 6666 };
interface Minted { installationId: number; repoIds: number[]; permissions: Record<string, string>; expiresAt: number }

export function rsaKey() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { pem: privateKey.export({ type: "pkcs1", format: "pem" }).toString(), publicKey };
}

/** An installation token in the longer, stateless shape GitHub is rolling out: longer than 256 characters and containing dots. */
const longToken = () => `ghs_${randomBytes(36).toString("base64url")}.${randomBytes(180).toString("base64url")}.${randomBytes(48).toString("base64url")}`;

export async function createGitHubFixture(root: string, opts: { appId?: number; slug?: string } = {}) {
  const clock = { now: Date.now() };
  const app = { id: opts.appId ?? 4242, slug: opts.slug ?? "devstudio-test", keys: [] as KeyObject[] };
  const key = rsaKey();
  app.keys.push(key.publicKey);
  const repos = new Map<number, FixtureRepo>();
  const installations = new Map<number, { id: number; account: string; permissions: Record<string, string>; repoIds: Set<number>; suspended?: string }>();
  const pulls: FixturePull[] = [];
  const tokens = new Map<string, Minted>();
  const issued: string[] = [];
  const mintRequests: { installationId: number; repository_ids?: number[]; permissions: Record<string, string> }[] = [];
  const calls: string[] = [];
  const pushes: { repoId: number; args: string[] }[] = [];
  const faults: { afterPush?: boolean; lostPushReply?: boolean; failPush?: boolean; afterCreatePull?: boolean;
    /** wave3-B1: GitHub merges (or enqueues), then the controller goes down before it reads the answer */
    lostMergeReply?: boolean; lostEnqueueReply?: boolean;
    /** review fix: GitHub answers the merge with a 502 and finishes the merge only later (call `finishMerge`) */
    slowMerge?: boolean;
    /** wave3-B1: the controller cannot reach GitHub at all (it is going down) until this is cleared */
    offline?: boolean } = {};
  // wave3-B1: merge requests GitHub received, merge queue entries by pull request number, and classic branch protection by `repo:branch`
  const merges: { number: number; sha?: string; method?: string; outcome: string }[] = [];
  const slowMerges = new Set<number>(); // review fix: merges GitHub accepted but has not finished
  const enqueues: { number: number; expectedHeadOid?: string; outcome: string }[] = [];
  const queue = new Map<number, { id: string; state: string; position: number; mergeGroupSha: string }>();
  const protection = new Map<string, any>();
  let nextPull = 1;
  // wave2-B1: what GitHub reports about CI and reviews, by repository (fixture state; webhooks are built from the same objects)
  const ci = { checkRuns: [] as any[], suites: [] as any[], statuses: [] as any[], workflowRuns: [] as any[], reviews: [] as any[], rules: new Map<string, any[]>(),
    logs: new Map<number, string>(), logDownloads: [] as { url: string; authorization: string | null }[] };
  const pats = new Map<string, { repoIds: number[]; permissions: Record<string, string> }>();
  let nextId = 5000;
  const stamp = () => new Date(clock.now).toISOString();

  async function addRepo(id: number, owner: string, name: string, files: Record<string, string> = { "readme.txt": "baseline" }, defaultBranch = "main") {
    const seed = join(root, "seed", String(id));
    const bare = join(root, "remotes", `${id}.git`);
    mkdirSync(seed, { recursive: true });
    mkdirSync(bare, { recursive: true });
    await checkedGit(bare, "init", "--quiet", "--bare", "-b", defaultBranch);
    await checkedGit(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
    await checkedGit(seed, "init", "--quiet", "-b", defaultBranch);
    for (const [path, content] of Object.entries(files)) await import("node:fs").then(fs => fs.writeFileSync(join(seed, path), content));
    await checkedGit(seed, "add", "-A");
    await checkedGit(seed, "-c", "user.name=fixture", "-c", "user.email=fixture@devstudio.local", "commit", "--quiet", "-m", "baseline");
    await checkedGit(seed, "push", "--quiet", bare, `${defaultBranch}:refs/heads/${defaultBranch}`);
    const repo = { id, owner, name, defaultBranch, bare, private: true };
    repos.set(id, repo);
    return repo;
  }

  /** A commit made on GitHub by someone else: on a branch of the repository (created if needed). Returns its SHA. */
  async function commitOnGitHub(repoId: number, branch: string, file: string, content: string) {
    const repo = repos.get(repoId)!;
    const work = join(root, "work", `${repoId}-${randomBytes(4).toString("hex")}`);
    mkdirSync(work, { recursive: true });
    await checkedGit(work, "init", "--quiet");
    const exists = (await git(repo.bare, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`)).code === 0;
    await checkedGit(work, "fetch", "--quiet", repo.bare, exists ? branch : repo.defaultBranch);
    await checkedGit(work, "checkout", "--quiet", "-B", "work", "FETCH_HEAD");
    await import("node:fs").then(fs => fs.writeFileSync(join(work, file), content));
    await checkedGit(work, "add", "-A");
    await checkedGit(work, "-c", "user.name=someone", "-c", "user.email=someone@example.test", "commit", "--quiet", "-m", `edit ${file}`);
    await checkedGit(work, "push", "--quiet", "--force", repo.bare, `HEAD:refs/heads/${branch}`);
    return checkedGit(work, "rev-parse", "HEAD");
  }

  /** wave3-B1: GitHub merges a pull request: a merge commit of its head onto the base branch. Returns the merge commit. */
  async function mergeOnGitHub(pull: FixturePull) {
    const repo = repos.get(pull.repoId)!;
    const work = join(root, "work", `merge-${pull.repoId}-${randomBytes(4).toString("hex")}`);
    mkdirSync(work, { recursive: true });
    await checkedGit(work, "init", "--quiet");
    await checkedGit(work, "fetch", "--quiet", repo.bare, `refs/heads/${pull.base}:refs/heads/base`, `refs/heads/${pull.head}:refs/heads/head`);
    await checkedGit(work, "checkout", "--quiet", "base");
    await checkedGit(work, "-c", "user.name=GitHub", "-c", "user.email=noreply@github.com", "merge", "--quiet", "--no-ff", "-m", `Merge pull request #${pull.number}`, "head");
    await checkedGit(work, "push", "--quiet", repo.bare, `HEAD:refs/heads/${pull.base}`);
    const sha = await checkedGit(work, "rev-parse", "HEAD");
    Object.assign(pull, { merged: true, state: "closed", mergeCommitSha: sha });
    clock.now += 1000; pull.updatedAt = stamp();
    return sha;
  }

  async function refOf(repoId: number, branch: string) {
    const found = await git(repos.get(repoId)!.bare, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
    return found.code === 0 ? found.stdout.trim() : undefined;
  }

  function checkJwt(header: string | null) {
    const jwt = header?.replace(/^Bearer /, "") ?? "";
    const [h, p, sig] = jwt.split(".");
    if (!h || !p || !sig) return false;
    const ok = app.keys.some(k => verify("RSA-SHA256", Buffer.from(`${h}.${p}`), k, Buffer.from(sig, "base64url")));
    const payload = JSON.parse(Buffer.from(p, "base64url").toString());
    const now = Math.floor(clock.now / 1000);
    return ok && JSON.parse(Buffer.from(h, "base64url").toString()).alg === "RS256" && payload.iss === String(app.id) && payload.exp > now && payload.iat <= now + 60 && payload.exp - payload.iat <= 600;
  }

  function tokenFor(header: string | null, repoId: number | undefined, permission: [string, "read" | "write"]) {
    const token = header?.replace(/^Bearer /, "") ?? "";
    const pat = pats.get(token);
    if (pat) {
      if (repoId !== undefined && !pat.repoIds.includes(repoId)) return "repository not in token scope";
      const level = pat.permissions[permission[0]];
      return !level || (permission[1] === "write" && level === "read") ? `token lacks ${permission[0]}:${permission[1]}` : undefined;
    }
    const minted = tokens.get(token);
    if (!minted || minted.expiresAt <= clock.now) return "expired or unknown token";
    const installation = installations.get(minted.installationId);
    if (!installation || installation.suspended) return "installation unavailable";
    if (repoId !== undefined && (!installation.repoIds.has(repoId) || (minted.repoIds.length && !minted.repoIds.includes(repoId)))) return "repository not in token scope";
    const level = minted.permissions[permission[0]];
    if (!level || (permission[1] === "write" && level === "read")) return `token lacks ${permission[0]}:${permission[1]}`;
    return undefined;
  }

  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const repoByPath = (owner: string, name: string) => [...repos.values()].find(r => r.owner.toLowerCase() === owner.toLowerCase() && r.name.toLowerCase() === name.toLowerCase());
  const pullView = async (pull: FixturePull) => ({ number: pull.number, node_id: pull.node_id, state: pull.state, draft: pull.draft, body: pull.body, title: pull.title,
    updated_at: pull.updatedAt ?? stamp(), merged: !!pull.merged,
    // wave3-B1: GitHub's own mergeability, and the merge commit once merged
    mergeable: pull.merged ? false : pull.mergeable === undefined ? true : pull.mergeable,
    mergeable_state: pull.merged ? "unknown" : pull.mergeableState ?? (pull.draft ? "draft" : "clean"),
    merge_commit_sha: pull.mergeCommitSha ?? null, merged_at: pull.merged ? stamp() : null,
    html_url: `https://github.com/${repos.get(pull.repoId)!.owner}/${repos.get(pull.repoId)!.name}/pull/${pull.number}`,
    head: { ref: pull.head, sha: await refOf(pull.repoId, pull.head), repo: { id: pull.repoId } }, base: { ref: pull.base } });

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (faults.offline) throw new Error("fetch failed: the controller is offline"); // wave3-B1
    if (url.origin === LOG_HOST) {
      // the signed log address: Studio must not send the installation credential here
      const authorization = new Headers(init?.headers).get("authorization");
      ci.logDownloads.push({ url: url.href, authorization });
      assert.equal(authorization, null, "the installation credential is never forwarded to the signed log address");
      const log = ci.logs.get(Number(url.pathname.split("/").at(-1)));
      return log === undefined ? json({}, 404) : new Response(log, { status: 200 });
    }
    assert.equal(url.origin, "https://api.github.com", "the App path talks only to the connection's API host");
    assert.equal(init?.redirect, /\/actions\/jobs\/\d+\/logs$/.test(url.pathname) ? "manual" : "error");
    const auth = new Headers(init?.headers).get("authorization");
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = url.pathname;
    calls.push(`${method} ${path}`);
    if (path === "/app") return checkJwt(auth) ? json({ id: app.id, slug: app.slug }) : json({ message: "Bad credentials" }, 401);
    let m = path.match(/^\/app\/installations\/(\d+)$/);
    if (m) {
      if (!checkJwt(auth)) return json({}, 401);
      const inst = installations.get(Number(m[1]));
      if (!inst) return json({ message: "Not Found" }, 404);
      return json({ id: inst.id, account: { login: inst.account, id: 9000 + inst.id, type: "Organization" }, permissions: inst.permissions,
        repository_selection: "selected", suspended_at: inst.suspended ?? null });
    }
    m = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
    if (m) {
      if (!checkJwt(auth)) return json({}, 401);
      const inst = installations.get(Number(m[1]));
      if (!inst) return json({}, 404);
      if (inst.suspended) return json({ message: "This installation has been suspended" }, 403);
      mintRequests.push({ installationId: inst.id, repository_ids: body?.repository_ids, permissions: body?.permissions });
      const repoIds: number[] = body?.repository_ids ?? [];
      if (repoIds.some(id => !inst.repoIds.has(id))) return json({ message: "There is at least one repository that does not exist or is not accessible" }, 422);
      for (const [name, level] of Object.entries(body?.permissions ?? {}) as [string, string][]) {
        const granted = inst.permissions[name];
        if (!granted || (level === "write" && granted === "read")) return json({ message: `permission ${name} not granted` }, 422);
      }
      const token = longToken();
      tokens.set(token, { installationId: inst.id, repoIds, permissions: body?.permissions ?? inst.permissions, expiresAt: clock.now + 3600_000 });
      issued.push(token);
      return json({ token, expires_at: new Date(clock.now + 3600_000).toISOString(), permissions: body?.permissions ?? inst.permissions,
        repository_selection: "selected" }, 201);
    }
    if (path === "/installation/repositories") {
      const minted = tokens.get(auth?.replace(/^Bearer /, "") ?? "");
      const refused = tokenFor(auth, undefined, ["metadata", "read"]);
      if (refused) return json({ message: refused }, 401);
      const inst = installations.get(minted!.installationId)!;
      const all = [...inst.repoIds].map(id => repos.get(id)!).filter(Boolean);
      const page = Number(url.searchParams.get("page") ?? 1), per = Number(url.searchParams.get("per_page") ?? 30);
      return json({ total_count: all.length, repositories: all.slice((page - 1) * per, page * per).map(r => ({ id: r.id, name: r.name, owner: { login: r.owner },
        private: r.private, default_branch: r.defaultBranch })) });
    }
    m = path.match(/^\/repositories\/(\d+)$/);
    if (m) {
      const refused = tokenFor(auth, Number(m[1]), ["metadata", "read"]);
      if (refused) return json({ message: refused }, refused.includes("scope") ? 404 : 401);
      const r = repos.get(Number(m[1]))!;
      return json({ id: r.id, name: r.name, owner: { login: r.owner }, default_branch: r.defaultBranch, private: r.private });
    }
    m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/pulls(?:\/(\d+))?$/);
    if (m) {
      const repo = repoByPath(decodeURIComponent(m[1]), decodeURIComponent(m[2]));
      if (!repo) return json({}, 404);
      const refused = tokenFor(auth, repo.id, ["pull_requests", method === "GET" ? "read" : "write"]);
      if (refused) return json({ message: refused }, 403);
      if (!m[3] && method === "GET") {
        const head = url.searchParams.get("head")?.split(":")[1];
        const list = pulls.filter(p => p.repoId === repo.id && p.state === "open" && (!head || p.head === head) && (!url.searchParams.get("base") || p.base === url.searchParams.get("base")));
        return json(await Promise.all(list.map(pullView)));
      }
      if (!m[3] && method === "POST") {
        if (pulls.some(p => p.repoId === repo.id && p.state === "open" && p.head === body.head)) return json({ message: "A pull request already exists" }, 422);
        if (!(await refOf(repo.id, body.head))) return json({ message: "head does not exist" }, 422);
        const pull: FixturePull = { number: nextPull++, node_id: `PR_kw${randomBytes(6).toString("hex")}`, repoId: repo.id, head: body.head, base: body.base,
          title: body.title, body: body.body, state: "open", draft: body.draft };
        pulls.push(pull);
        // the draft exists on GitHub, but the controller goes down before it reads the reply
        if (faults.afterCreatePull) { faults.afterCreatePull = false; throw new Error("controller stopped after the draft was opened"); }
        return json(await pullView(pull), 201);
      }
      const pull = pulls.find(p => p.repoId === repo.id && p.number === Number(m![3]));
      if (!pull) return json({}, 404);
      if (method === "GET") return json(await pullView(pull));
      if (method === "PATCH") { if (body.state) pull.state = body.state; pull.updatedAt = stamp(); return json(await pullView(pull)); }
    }
    // wave2-B1: a repository by owner and name, then checks, statuses, workflow runs, job logs, reviews and branch rules
    m = path.match(/^\/repos\/([^/]+)\/([^/]+)$/);
    if (m && method === "GET") {
      const r = repoByPath(decodeURIComponent(m[1]), decodeURIComponent(m[2]));
      const refused = r ? tokenFor(auth, r.id, ["metadata", "read"]) : "not found";
      if (!r || refused) return json({ message: refused }, 404);
      return json({ id: r.id, name: r.name, owner: { login: r.owner }, default_branch: r.defaultBranch, private: r.private });
    }
    m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/(.+)$/);
    const ciRepo = m && repoByPath(decodeURIComponent(m[1]), decodeURIComponent(m[2]));
    if (m && ciRepo && method === "GET") {
      const rest = m[3];
      const need = (permission: string) => tokenFor(auth, ciRepo.id, [permission, "read"]);
      let k = rest.match(/^commits\/([0-9a-f]{40})\/(check-runs|check-suites|statuses)$/);
      if (k) {
        const refused = need(k[2] === "statuses" ? "statuses" : "checks");
        if (refused) return json({ message: refused }, 403);
        const of = (list: any[]) => list.filter(x => x.repoId === ciRepo.id && x.head_sha === k![1]).map(({ repoId, ...x }) => x);
        if (k[2] === "check-runs") { const runs = of(ci.checkRuns); return json({ total_count: runs.length, check_runs: runs }); }
        if (k[2] === "check-suites") { const suites = of(ci.suites); return json({ total_count: suites.length, check_suites: suites }); }
        return json(of(ci.statuses).sort((a, b) => b.updated_at.localeCompare(a.updated_at)).map(({ head_sha, ...x }) => x));
      }
      if (rest === "actions/runs") {
        const refused = need("actions");
        if (refused) return json({ message: refused }, 403);
        const runs = ci.workflowRuns.filter(r => r.repoId === ciRepo.id && (!url.searchParams.get("head_sha") || r.head_sha === url.searchParams.get("head_sha"))).map(({ repoId, ...x }) => x);
        return json({ total_count: runs.length, workflow_runs: runs });
      }
      k = rest.match(/^actions\/jobs\/(\d+)\/logs$/);
      if (k) {
        const refused = need("actions");
        if (refused) return json({ message: refused }, 403);
        if (!ci.logs.has(Number(k[1]))) return json({ message: "Not Found" }, 404);
        return new Response(null, { status: 302, headers: { location: `${LOG_HOST}/logs/${k[1]}` } });
      }
      k = rest.match(/^pulls\/(\d+)\/reviews$/);
      if (k) {
        const refused = need("pull_requests");
        if (refused) return json({ message: refused }, 403);
        return json(ci.reviews.filter(r => r.repoId === ciRepo.id && r.pull === Number(k![1])).map(({ repoId, pull, ...x }) => x));
      }
      k = rest.match(/^rules\/branches\/(.+)$/);
      if (k) {
        const refused = need("metadata");
        if (refused) return json({ message: refused }, 403);
        return json(ci.rules.get(`${ciRepo.id}:${decodeURIComponent(k[1])}`) ?? []);
      }
      // wave3-B1: a branch, with its tip and classic protection's required checks
      k = rest.match(/^branches\/(.+)$/);
      if (k) {
        const refused = tokenFor(auth, ciRepo.id, ["contents", "read"]);
        if (refused) return json({ message: refused }, 403);
        const name = decodeURIComponent(k[1]);
        const sha = await refOf(ciRepo.id, name);
        if (!sha) return json({ message: "Branch not found" }, 404);
        const guarded = protection.get(`${ciRepo.id}:${name}`);
        return json({ name, commit: { sha }, protected: !!guarded, ...(guarded && { protection: guarded }) });
      }
    }
    // wave3-B1: the REST merge endpoint, with the expected head guard
    m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/merge$/);
    if (m && method === "PUT") {
      const repo = repoByPath(decodeURIComponent(m[1]), decodeURIComponent(m[2]));
      const pull = repo && pulls.find(p => p.repoId === repo.id && p.number === Number(m![3]));
      if (!repo || !pull) return json({ message: "Not Found" }, 404);
      const refused = tokenFor(auth, repo.id, ["contents", "write"]);
      if (refused) { merges.push({ number: pull.number, sha: body?.sha, method: body?.merge_method, outcome: "forbidden" }); return json({ message: "Resource not accessible by integration" }, 403); }
      const head = await refOf(repo.id, pull.head);
      const refuse = (status: number, message: string) => { merges.push({ number: pull.number, sha: body?.sha, method: body?.merge_method, outcome: message }); return json({ message }, status); };
      if (pull.merged || pull.state !== "open" || pull.draft) return refuse(405, "Pull Request is not mergeable");
      if (body?.sha && body.sha !== head) return refuse(409, "Head branch was modified. Review and try the merge again.");
      if ((ci.rules.get(`${repo.id}:${pull.base}`) ?? []).some((r: any) => r.type === "merge_queue")) return refuse(405, "Changes must be made through the merge queue");
      if (pull.mergeable === false || !["clean", "unstable", "has_hooks", undefined].includes(pull.mergeableState)) return refuse(405, "Pull Request is not mergeable");
      if (faults.slowMerge) { faults.slowMerge = false; slowMerges.add(pull.number); merges.push({ number: pull.number, sha: body?.sha, method: body?.merge_method, outcome: "accepted" }); return json({ message: "Bad Gateway" }, 502); }
      const sha = await mergeOnGitHub(pull);
      merges.push({ number: pull.number, sha: body?.sha, method: body?.merge_method, outcome: "merged" });
      if (faults.lostMergeReply) { faults.lostMergeReply = false; faults.offline = true; throw new Error("controller stopped after GitHub merged"); }
      return json({ sha, merged: true, message: "Pull Request successfully merged" });
    }
    // wave3-B1: GraphQL: add to the merge queue, mark ready for review, and read a pull request's merge queue entry
    if (path === "/graphql" && method === "POST") {
      const query = String(body?.query ?? ""), vars = body?.variables ?? {};
      const byNode = (id: unknown) => pulls.find(p => p.node_id === id);
      if (/enqueuePullRequest/.test(query)) {
        const pull = byNode(vars.id);
        if (!pull) return json({ errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node" }] });
        const refused = tokenFor(auth, pull.repoId, ["contents", "write"]);
        if (refused) { enqueues.push({ number: pull.number, expectedHeadOid: vars.head, outcome: "forbidden" }); return json({ errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }] }); }
        const head = await refOf(pull.repoId, pull.head);
        const error = (message: string) => { enqueues.push({ number: pull.number, expectedHeadOid: vars.head, outcome: message }); return json({ data: { enqueuePullRequest: null }, errors: [{ message }] }); };
        if (vars.head !== head) return error("The expected head OID does not match the pull request's head");
        if (pull.draft || pull.state !== "open") return error("Pull request is not in a state that can be added to the merge queue");
        if (!(ci.rules.get(`${pull.repoId}:${pull.base}`) ?? []).some((r: any) => r.type === "merge_queue")) return error("The base branch does not use a merge queue");
        const entry = { id: `MQE_${randomBytes(6).toString("hex")}`, state: "AWAITING_CHECKS", position: queue.size + 1, mergeGroupSha: randomBytes(20).toString("hex") };
        queue.set(pull.number, entry);
        enqueues.push({ number: pull.number, expectedHeadOid: vars.head, outcome: "queued" });
        if (faults.lostEnqueueReply) { faults.lostEnqueueReply = false; faults.offline = true; throw new Error("controller stopped after GitHub queued it"); }
        return json({ data: { enqueuePullRequest: { mergeQueueEntry: { id: entry.id, state: entry.state, position: entry.position, headCommit: { oid: entry.mergeGroupSha } } } } });
      }
      if (/markPullRequestReadyForReview/.test(query)) {
        const pull = byNode(vars.id);
        if (!pull) return json({ errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node" }] });
        const refused = tokenFor(auth, pull.repoId, ["pull_requests", "write"]);
        if (refused) return json({ errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }] });
        pull.draft = false; pull.updatedAt = stamp();
        return json({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
      }
      if (/mergeQueueEntry/.test(query)) {
        const repo = repoByPath(String(vars.owner), String(vars.name));
        const pull = repo && pulls.find(p => p.repoId === repo.id && p.number === vars.number);
        if (!repo || !pull) return json({ data: { repository: null }, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }] });
        const refused = tokenFor(auth, repo.id, ["pull_requests", "read"]);
        if (refused) return json({ errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }] });
        const entry = queue.get(pull.number);
        return json({ data: { repository: { pullRequest: { mergeQueueEntry: entry ? { id: entry.id, state: entry.state, position: entry.position, headCommit: { oid: entry.mergeGroupSha } } : null } } } });
      }
      return json({ errors: [{ message: "Unknown fixture query" }] });
    }
    return json({ message: "Not Found" }, 404);
  };

  const gitRunner: typeof run = async (cmd, args, options) => {
    assert.equal(cmd, "git");
    const env = options?.env ?? {};
    const header = String(env.GIT_CONFIG_VALUE_0 ?? "");
    const token = Buffer.from(header.replace(/^Authorization: Basic /, ""), "base64").toString().replace(/^x-access-token:/, "");
    for (const arg of args) for (const t of issued) assert.ok(!arg.includes(t), "no credential in Git arguments");
    assert.equal(env.GIT_ALLOW_PROTOCOL, "https");
    assert.equal(env.GIT_CONFIG_KEY_0, "http.https://github.com/.extraHeader");
    assert.equal(env.GIT_CONFIG_VALUE_2, "/dev/null", "hooks are off");
    let repoId: number | undefined;
    const mapped = args.map(arg => {
      const m = arg.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+?)\.git$/);
      if (!m) return arg;
      const repo = repoByPath(m[1], m[2]);
      assert.ok(repo, `unknown fixture repository ${arg}`);
      repoId = repo.id;
      return `file://${repo.bare}`;
    });
    assert.ok(repoId, "the transport only talks to GitHub");
    const verb = args[0];
    const refused = tokenFor(`Bearer ${token}`, repoId, ["contents", verb === "push" ? "write" : "read"]);
    if (refused) return { code: 128, stdout: "", stderr: `remote: ${refused}\nfatal: Authentication failed for 'https://github.com/'` } as ExecResult;
    if (verb === "push" && faults.failPush) { faults.failPush = false; return { code: 128, stdout: "", stderr: "fatal: unable to access: Connection reset" }; }
    const result = await run("git", mapped, { ...options, env: { ...env, GIT_ALLOW_PROTOCOL: "file" } });
    if (verb === "push") {
      pushes.push({ repoId: repoId!, args });
      // the push landed on GitHub, but the controller goes down before it hears back
      if (faults.afterPush) { faults.afterPush = false; throw new Error("controller stopped after the push"); }
      // the push landed, but the reply was lost: Studio must read the branch before deciding
      if (faults.lostPushReply) { faults.lostPushReply = false; return { code: 128, stdout: "", stderr: "fatal: the remote end hung up unexpectedly" }; }
    }
    return result;
  };

  function install(id: number, account: string, repoIds: number[], permissions: Record<string, string> = { ...FULL_PERMISSIONS }) {
    installations.set(id, { id, account, permissions, repoIds: new Set(repoIds) });
  }

  // ───────── wave2-B1: CI on GitHub, and the webhooks that describe it ─────────

  const repoPayload = (repoId: number) => { const r = repos.get(repoId)!; return { id: r.id, name: r.name, full_name: `${r.owner}/${r.name}`, owner: { login: r.owner } }; };
  const installationOf = (repoId: number) => [...installations.values()].find(i => i.repoIds.has(repoId))?.id;
  const site = (repoId: number) => `https://github.com/${repos.get(repoId)!.owner}/${repos.get(repoId)!.name}`;

  /** Record (or update) a check run on GitHub and return the `check_run` webhook payload that describes it as it is now. */
  function checkRun(repoId: number, run: { head_sha: string; name: string; status?: string; conclusion?: string | null; id?: number; app?: string; branch?: string;
    output?: { title?: string; summary?: string } }) {
    const existing = run.id ? ci.checkRuns.find(r => r.id === run.id) : undefined;
    const id = run.id ?? nextId++;
    const done = (run.status ?? "completed") === "completed";
    const value = { ...existing, id, repoId, head_sha: run.head_sha, name: run.name, status: run.status ?? "completed",
      conclusion: done ? run.conclusion ?? "success" : null,
      app: { id: PRODUCER_IDS[run.app ?? "github-actions"] ?? 1, slug: run.app ?? "github-actions", name: run.app ?? "GitHub Actions" }, // wave3-B1: the producer's App ID
      started_at: existing?.started_at ?? stamp(), completed_at: done ? stamp() : null,
      html_url: `${site(repoId)}/runs/${id}`, output: run.output ?? { title: null, summary: null },
      check_suite: { head_branch: run.branch ?? null }, pull_requests: [] };
    if (existing) Object.assign(existing, value); else ci.checkRuns.push(value);
    const { repoId: _, ...wire } = value;
    return { action: done ? "completed" : value.status === "queued" ? "created" : "in_progress", check_run: structuredClone(wire),
      repository: repoPayload(repoId), installation: { id: installationOf(repoId) } };
  }
  function checkSuite(repoId: number, suite: { head_sha: string; status?: string; conclusion?: string | null; app?: string; branch?: string }) {
    const value = { id: nextId++, repoId, head_sha: suite.head_sha, status: suite.status ?? "queued", conclusion: suite.conclusion ?? null, head_branch: suite.branch ?? null,
      app: { slug: suite.app ?? "github-actions", name: suite.app ?? "GitHub Actions" }, created_at: stamp(), updated_at: stamp(), pull_requests: [] };
    ci.suites.push(value);
    const { repoId: _, ...wire } = value;
    return { action: suite.status === "completed" ? "completed" : "requested", check_suite: structuredClone(wire), repository: repoPayload(repoId), installation: { id: installationOf(repoId) } };
  }
  function status(repoId: number, st: { sha: string; context: string; state: "pending" | "success" | "failure" | "error"; description?: string; branch?: string }) {
    const value = { id: nextId++, repoId, head_sha: st.sha, sha: st.sha, context: st.context, state: st.state, description: st.description ?? null,
      target_url: `https://ci.example.test/${st.context}`, created_at: stamp(), updated_at: stamp() };
    ci.statuses.push(value);
    const { repoId: _, head_sha, ...wire } = value;
    return { ...wire, branches: st.branch ? [{ name: st.branch }] : [], repository: repoPayload(repoId), installation: { id: installationOf(repoId) } };
  }
  function workflowRun(repoId: number, run: { head_sha: string; name: string; status?: string; conclusion?: string | null; id?: number; attempt?: number; branch?: string }) {
    const existing = run.id ? ci.workflowRuns.find(r => r.id === run.id) : undefined;
    const id = run.id ?? nextId++;
    const done = (run.status ?? "completed") === "completed";
    const value = { ...existing, id, repoId, head_sha: run.head_sha, name: run.name, status: run.status ?? "completed",
      conclusion: done ? run.conclusion ?? "success" : null, run_number: existing?.run_number ?? nextId++, run_attempt: run.attempt ?? existing?.run_attempt ?? 1,
      head_branch: run.branch ?? null, created_at: existing?.created_at ?? stamp(), updated_at: stamp(), run_started_at: existing?.run_started_at ?? stamp(),
      html_url: `${site(repoId)}/actions/runs/${id}`, pull_requests: [] };
    if (existing) Object.assign(existing, value); else ci.workflowRuns.push(value);
    const { repoId: _, ...wire } = value;
    return { action: done ? "completed" : "in_progress", workflow_run: structuredClone(wire), repository: repoPayload(repoId), installation: { id: installationOf(repoId) } };
  }
  function review(repoId: number, number: number, rv: { user: string; state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED"; commit_id: string }) {
    const value = { id: nextId++, repoId, pull: number, user: { login: rv.user }, state: rv.state, commit_id: rv.commit_id, submitted_at: stamp(),
      html_url: `${site(repoId)}/pull/${number}#review` };
    ci.reviews.push(value);
    const { repoId: _, pull, ...wire } = value;
    return wire;
  }
  /** The `pull_request` (or, with a review, `pull_request_review`) payload for a fixture pull request as it is now. */
  async function pullPayload(number: number, action = "synchronize", reviewWire?: object) {
    const pull = pulls.find(p => p.number === number)!;
    return { action, number, pull_request: await pullView(pull), repository: repoPayload(pull.repoId), installation: { id: installationOf(pull.repoId) }, ...(reviewWire && { review: reviewWire }) };
  }

  /** A webhook delivery as GitHub sends it: headers and the raw body, signed with the secret (another secret makes a bad signature). */
  function webhook(event: string, payload: object, opts: { secret?: string; deliveryId?: string; body?: Buffer } = {}) {
    const body = opts.body ?? Buffer.from(JSON.stringify(payload));
    const signature = `sha256=${createHmac("sha256", opts.secret ?? WEBHOOK_VALUE).update(body).digest("hex")}`;
    return { headers: { "x-github-event": event, "x-github-delivery": opts.deliveryId ?? randomUUID(), "x-hub-signature-256": signature,
      "x-github-hook-installation-target-type": "integration", "x-github-hook-installation-target-id": String(app.id), "content-type": "application/json" } as Record<string, string>, body };
  }

  return { clock, app, key, repos, installations, pulls, tokens, issued, mintRequests, calls, pushes, faults, fetcher, git: gitRunner,
    addRepo, commitOnGitHub, refOf, install, ci, checkRun, checkSuite, status, workflowRun, review, pullPayload, webhook,
    // wave3-B1: merges and the merge queue
    merges, enqueues, queue, protection,
    /**
     * GitHub runs the merge queue: the entry's merge group merges only once every check the base branch requires passed on the
     * merge-group commit. Returns the merge commit, or undefined while a required check has not passed.
     */
    async finishQueue(number: number) {
      const pull = pulls.find(p => p.number === number)!;
      const entry = queue.get(number);
      if (!entry) return undefined;
      const required = (ci.rules.get(`${pull.repoId}:${pull.base}`) ?? []).flatMap((r: any) => r.type === "required_status_checks" ? r.parameters.required_status_checks.map((c: any) => c.context) : []);
      const passed = (name: string) => ci.checkRuns.filter(r => r.repoId === pull.repoId && r.head_sha === entry.mergeGroupSha && r.name === name).sort((a, b) => b.id - a.id)[0]?.conclusion === "success";
      if (!required.every(passed)) { entry.state = "AWAITING_CHECKS"; return undefined; }
      queue.delete(number);
      return mergeOnGitHub(pull);
    },
    /** review fix: GitHub finishes a merge it accepted with a 502 (`faults.slowMerge`). */
    async finishMerge(number: number) {
      if (!slowMerges.delete(number)) return undefined;
      return mergeOnGitHub(pulls.find(p => p.number === number)!);
    },
    /** GitHub takes an entry out of the queue (a merge-group check failed). */
    dropFromQueue(number: number) { queue.delete(number); },
    /** a personal access token (legacy token delivery) GitHub accepts for these repositories */
    pat(token: string, repoIds: number[], permissions: Record<string, string>) { pats.set(token, { repoIds, permissions }); },
    uninstall(id: number) { installations.delete(id); },
    /** someone changed the pull request on GitHub (a push to its branch, a title edit): its `updated_at` moves on */
    touchPull(number: number) { const pull = pulls.find(p => p.number === number)!; clock.now += 1000; pull.updatedAt = stamp(); return pull; },
    rotateKey() { const next = rsaKey(); app.keys = [next.publicKey]; return next.pem; } };
}
export type GitHubFixture = Awaited<ReturnType<typeof createGitHubFixture>>;

/**
 * wave2-B1: a task delivered as a draft pull request through the App: repository 101 (acme/widgets) imported, one fixture step
 * run, and the change published. Returns the draft's number, branch and the validated head GitHub has.
 */
export async function deliveredDraft(p: Platform, connectionId: string, title = "Deliver a draft") {
  const [binding] = await p.github.importRepositories({ connectionId, installationId: 77, githubRepositoryIds: [101] }, ALICE);
  const { initiative, execution } = await runFixtureTask(p, binding.repositoryId, title);
  const batch = p.integration.enqueue(initiative.id, [execution.changeSetId!]);
  await p.integration.process(batch.id, "pull-request");
  assert.equal(batch.state, "published");
  const delivery = Object.values(p.store.state.deliveries).find(d => d.batchId === batch.id)!;
  return { binding, initiative, batch, delivery, head: batch.validatedHead!, branch: `devstudio/delivery/${initiative.id.toLowerCase()}`, number: delivery.pullRequest!.number! };
}
