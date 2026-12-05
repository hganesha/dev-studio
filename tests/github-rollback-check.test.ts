import { DATA } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkedGit, git, run } from "../packages/common/fsutil.ts";
import { branchNames, checkRepositoryArgument, createRollbackCheck, describePlan, preflight } from "../scripts/github-rollback-scenarios.ts";

// Runs the scenario logic of `npm run github-rollback-check` against a stand-in for GitHub: a local bare repository plays
// the remote (git pushes really land there) and a small model of the REST endpoints reads and moves its refs.
// The real GitHubPublisher is used throughout; only its fetcher and git runner are swapped.

const TOKEN = "fixture_credential_not_for_a_live_forge";
const REMOTE = "https://github.com/example/sample.git";
type Pull = { number: number; state: string; draft: boolean; head: string; base: string; body: string };

async function forge(name: string, faults: { ignoreDelete?: boolean; ignoreRestore?: boolean; createStatus?: (head: string) => number | undefined } = {}) {
  const root = join(DATA, name);
  const bare = join(root, "remote.git");
  const seed = join(root, "seed");
  mkdirSync(seed, { recursive: true });
  writeFileSync(join(seed, "README.md"), "throwaway\n");
  await checkedGit(root, "init", "-q", "--bare", "-b", "main", bare);
  await checkedGit(seed, "init", "-q", "-b", "main");
  await checkedGit(seed, "add", "-A");
  await checkedGit(seed, "-c", "user.name=fixture", "-c", "user.email=fixture@devstudio.local", "commit", "-qm", "seed");
  await checkedGit(seed, "push", "-q", bare, "main");
  const pulls: Pull[] = [];
  const calls: string[] = [];
  const refOf = async (branch: string) => {
    const result = await git(bare, "rev-parse", "--verify", "-q", `refs/heads/${branch}`);
    return result.code ? undefined : result.stdout.trim();
  };

  const fetcher: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    const method = options?.method ?? "GET";
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(new Headers(options?.headers).get("authorization"), `Bearer ${TOKEN}`);
    const path = decodeURIComponent(url.pathname.replace("/repos/example/sample", ""));
    calls.push(`${method} ${path}`);
    const body = options?.body ? JSON.parse(String(options.body)) : undefined;
    if (path === "") return Response.json({ default_branch: "main", private: false, archived: false, permissions: { push: true } });
    const ref = path.match(/^\/git\/refs?\/heads\/(.+)$/);
    if (ref) {
      const branch = ref[1];
      if (method === "GET") { const sha = await refOf(branch); return sha ? Response.json({ ref: `refs/heads/${branch}`, object: { sha } }) : Response.json({}, { status: 404 }); }
      if (method === "PATCH") { if (!faults.ignoreRestore) await checkedGit(bare, "update-ref", `refs/heads/${branch}`, body.sha); return Response.json({}); }
      if (method === "DELETE") {
        if (!await refOf(branch)) return Response.json({}, { status: 422 });
        if (!faults.ignoreDelete) await checkedGit(bare, "update-ref", "-d", `refs/heads/${branch}`);
        return new Response(null, { status: 204 });
      }
    }
    if (path === "/pulls" && method === "GET") {
      const head = url.searchParams.get("head")!.replace("example:", "");
      return Response.json(pulls.filter(p => p.state === url.searchParams.get("state") && p.head === head && p.base === url.searchParams.get("base")));
    }
    if (path === "/pulls" && method === "POST") {
      const status = faults.createStatus?.(body.head);
      if (status) return Response.json({}, { status });
      if (!await refOf(body.head)) return Response.json({}, { status: 422 });
      const pull = { number: pulls.length + 1, state: "open", draft: body.draft, head: body.head, base: body.base, body: body.body };
      pulls.push(pull);
      return Response.json(pull, { status: 201 });
    }
    const pull = path.match(/^\/pulls\/(\d+)$/);
    const found = pull && pulls.find(p => p.number === Number(pull[1]));
    if (found && method === "GET") return Response.json(found);
    if (found && method === "PATCH") { found.state = body.state; return Response.json(found); }
    return Response.json({}, { status: 404 });
  };

  // the real git, with github.com swapped for the bare repository (and the https-only guard relaxed for it)
  const gitRunner: typeof run = async (cmd, args, options) => {
    assert.ok(!args.some(arg => arg.includes(TOKEN)), "the token is never a git argument");
    assert.equal(options?.env?.GIT_ALLOW_PROTOCOL, "https");
    assert.ok(args.includes(REMOTE), `git talks only to the named repository: ${args.join(" ")}`);
    const env = { ...options!.env };
    delete env.GIT_ALLOW_PROTOCOL;
    return run(cmd, args.map(arg => arg === REMOTE ? bare : arg), { ...options, env });
  };

  const deliveryBranches = async () => (await git(bare, "for-each-ref", "--format=%(refname)", "refs/heads/devstudio")).stdout.trim().split("\n").filter(Boolean);
  return { bare, root, pulls, calls, refOf, fetcher, gitRunner, deliveryBranches };
}

function checkWith(f: Awaited<ReturnType<typeof forge>>, runId: string) {
  const lines: string[] = [];
  const workDir = mkdtempSync(join(f.root, "work-"));
  const check = createRollbackCheck({
    owner: "example", repository: "sample", token: TOKEN, runId, fetcher: f.fetcher, gitRunner: f.gitRunner,
    log: line => lines.push(line), settleMs: 0, sleep: async () => {}, workDir,
  });
  return { check, lines, workDir };
}
const failures = (results: { name: string; ok: boolean }[]) => results.filter(r => !r.ok).map(r => r.name);

test("against a GitHub that behaves, all three scenarios pass and nothing is left behind", async () => {
  const f = await forge("rollback-check-ok");
  const { check, lines, workDir } = checkWith(f, "ok1");
  const results = await check.run();
  assert.deepEqual(failures(results), [], lines.join("\n"));
  assert.equal(results.length, 9);
  assert.ok(results.some(r => r.name.startsWith("3 ") && r.name.includes("refused") && r.ok));
  assert.deepEqual(await f.deliveryBranches(), [], "every delivery branch was removed");
  assert.equal((await git(f.bare, "log", "--format=%s", "main")).stdout.trim(), "seed", "the default branch never moved");
  assert.equal(f.pulls.length, 3);
  assert.ok(f.pulls.every(p => p.state === "closed" && p.draft), "every draft it opened is closed");
  assert.deepEqual(readdirSync(workDir), [], "the temporary clone is gone");
  assert.ok(lines.some(line => line.includes("cleanup: closed draft #3")), "scenario 3's draft is closed by cleanup, not by the rollback");
  assert.ok(!lines.join("\n").includes(TOKEN));
  const touched = f.calls.filter(c => !c.startsWith("GET") && c.includes("/git/refs/"));
  assert.ok(touched.every(c => /\/git\/refs\/heads\/devstudio\/delivery\/init-rbcheckok1[abc]$/.test(c)), touched.join("\n"));
});

test("a rollback that does not delete or restore the branch is reported as FAIL, and cleanup says what it could not remove", async () => {
  const f = await forge("rollback-check-broken", { ignoreDelete: true, ignoreRestore: true });
  const { check, lines } = checkWith(f, "broken1");
  const results = await check.run();
  assert.deepEqual(failures(results), ["1 new branch: rollback deleted the branch", "2 existing branch: rollback restored the branch to its previous head"], lines.join("\n"));
  assert.ok((await check.cleanup()).length > 0, "this stand-in ignores deletes, so cleanup reports what it could not remove");
  assert.ok(lines.some(line => line.startsWith("cleanup problem: delete devstudio/delivery/init-rbcheckbroken1")));
});

test("when a scenario breaks half-way the others still run and everything created is cleaned up", async () => {
  const names = branchNames("half1");
  const f = await forge("rollback-check-half", { createStatus: head => head === names.restored ? 500 : undefined });
  const { check, lines, workDir } = checkWith(f, "half1");
  const results = await check.run();
  assert.deepEqual(failures(results), ["2 existing branch: ran to the end"], lines.join("\n"));
  assert.match(results.find(r => !r.ok)!.detail, /could not create draft pull request \(HTTP 500\)/);
  assert.ok(results.some(r => r.name.startsWith("3 ") && r.ok), "scenario 3 still ran");
  assert.deepEqual(await f.deliveryBranches(), [], "scenario 2's pushed branch was deleted by cleanup");
  assert.ok(f.pulls.every(p => p.state === "closed"));
  assert.deepEqual(readdirSync(workDir), []);
});

test("it stops before changing anything when one of its branches already exists, and leaves that branch alone", async () => {
  const f = await forge("rollback-check-taken");
  const names = branchNames("taken1");
  await checkedGit(f.bare, "update-ref", `refs/heads/${names.foreign}`, "main");
  const { check, lines } = checkWith(f, "taken1");
  const results = await check.run();
  assert.equal(results.length, 1);
  assert.equal(results[0].name, "setup");
  assert.match(results[0].detail, /already exists on GitHub/);
  assert.deepEqual(f.calls.filter(c => !c.startsWith("GET")), [], lines.join("\n"));
  assert.deepEqual(await f.deliveryBranches(), [`refs/heads/${names.foreign}`]);
});

test("the repository must be named, well formed, and not this project's own", () => {
  const remotes = ["git@github.com:Someone/dev-studio.git", "https://github.com/someone/dev-studio"];
  assert.match(String(checkRepositoryArgument(undefined, remotes)), /--repo owner\/name/);
  assert.match(String(checkRepositoryArgument("not-a-repo", remotes)), /not owner\/name/);
  assert.match(String(checkRepositoryArgument("someone/dev-studio", remotes)), /this project's own repository/);
  assert.match(String(checkRepositoryArgument("SOMEONE/Dev-Studio.git", remotes)), /this project's own repository/);
  assert.deepEqual(checkRepositoryArgument("someone/rollback-sandbox", remotes), { owner: "someone", repository: "rollback-sandbox" });
});

test("the plan names every branch it will touch, and the read-only preflight reports the default branch", async () => {
  const plan = describePlan({ owner: "someone", repository: "rollback-sandbox" }, "plan1").join("\n");
  for (const branch of Object.values(branchNames("plan1"))) assert.ok(plan.includes(branch), branch);
  assert.match(plan, /https:\/\/github\.com\/someone\/rollback-sandbox/);
  const f = await forge("rollback-check-preflight");
  const found = await preflight({ owner: "example", repository: "sample", token: TOKEN, fetcher: f.fetcher });
  assert.equal(found.defaultBranch, "main");
  assert.deepEqual(f.calls, ["GET "], "the preflight only reads");
});
