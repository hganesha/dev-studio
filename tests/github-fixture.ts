import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, verify, type KeyObject } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkedGit, git, run, type ExecResult } from "../packages/common/fsutil.ts";
import { waitFor } from "./helpers.ts";
import type { Platform } from "../apps/control-plane/src/platform.ts";

/** A signed-in admin, as the routes pass it. */
export const ALICE = { id: "alice", role: "admin" };
export const WEBHOOK_VALUE = "whsec_fixture_value_not_for_a_live_forge_0123";

/**
 * A Studio connected to the fixture GitHub: App 4242 with installation 77 on `acme` (widgets 101, other 102) and, elsewhere,
 * installation 78 on `intruder` (201). `open()` starts another controller on the same data directory (a restart).
 */
export async function connectedStudio(dir: string) {
  const fx = await createGitHubFixture(join(dir, "gh"));
  await fx.addRepo(101, "acme", "widgets");
  await fx.addRepo(102, "acme", "other");
  await fx.addRepo(201, "intruder", "elsewhere");
  fx.install(77, "acme", [101, 102]);
  fx.install(78, "intruder", [201]);
  const keyFile = join(mkdtempSync(join(tmpdir(), "devstudio-key-")), "secrets.key");
  const { createPlatform } = await import("../apps/control-plane/src/platform.ts");
  const open = () => createPlatform({ dataDir: join(dir, "data"), reconcile: false, secretsKeyFile: keyFile,
    github: { fetcher: fx.fetcher, git: fx.git, now: () => fx.clock.now } });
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
export interface FixturePull { number: number; node_id: string; repoId: number; head: string; base: string; title: string; body: string; state: "open" | "closed"; draft: boolean }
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
  const faults: { afterPush?: boolean; lostPushReply?: boolean; failPush?: boolean; afterCreatePull?: boolean } = {};
  let nextPull = 1;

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
    html_url: `https://github.com/${repos.get(pull.repoId)!.owner}/${repos.get(pull.repoId)!.name}/pull/${pull.number}`,
    head: { ref: pull.head, sha: await refOf(pull.repoId, pull.head), repo: { id: pull.repoId } }, base: { ref: pull.base } });

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    assert.equal(url.origin, "https://api.github.com", "the App path talks only to the connection's API host");
    assert.equal(init?.redirect, "error");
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
      if (method === "PATCH") { if (body.state) pull.state = body.state; return json(await pullView(pull)); }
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

  function install(id: number, account: string, repoIds: number[], permissions: Record<string, string> = { metadata: "read", contents: "write", pull_requests: "write" }) {
    installations.set(id, { id, account, permissions, repoIds: new Set(repoIds) });
  }

  return { clock, app, key, repos, installations, pulls, tokens, issued, mintRequests, calls, pushes, faults, fetcher, git: gitRunner,
    addRepo, commitOnGitHub, refOf, install,
    rotateKey() { const next = rsaKey(); app.keys = [next.publicKey]; return next.pem; } };
}
export type GitHubFixture = Awaited<ReturnType<typeof createGitHubFixture>>;
