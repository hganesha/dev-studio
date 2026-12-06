import { DATA } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Fastify from "fastify";
import { checkedGit, git } from "../packages/common/fsutil.ts";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { GitHubAppPublisher, INSTALLATION_TOKEN, PRIVATE_KEY, REFRESH_MARGIN_MS } from "../packages/github-app/index.ts";
import { ALICE, WEBHOOK_VALUE, connectedStudio, filesContaining, rsaKey, runFixtureTask } from "./github-fixture.ts";

// wave1-B5 (docs/github-integration-plan.md Phase 1): the GitHub App connection, credential broker and repository binding,
// against the fixture HTTP and Git transports in github-fixture.ts. Nothing here reaches GitHub.

test("a connected App imports a repository through its installation and a task pins the commit GitHub has", { timeout: 120_000 }, async () => {
  const { fx, p, connection } = await connectedStudio(join(DATA, "import"));
  const installation = p.store.state.githubInstallations[`${connection.id}:77`];
  assert.equal(installation.state, "active");
  assert.deepEqual(installation.missingPermissions, []);
  assert.deepEqual(installation.repositories.map(r => `${r.owner}/${r.name}`).sort(), ["acme/other", "acme/widgets"]);
  assert.deepEqual(fx.mintRequests.at(-1), { installationId: 77, repository_ids: undefined, permissions: { metadata: "read" } }, "the inventory token asks for metadata only");

  const [binding] = await p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101] }, ALICE);
  assert.equal(binding.studioWorkspaceId, "default");
  assert.equal(binding.state, "bound");
  assert.deepEqual([binding.host, binding.githubRepositoryId, binding.owner, binding.name, binding.defaultBranch], ["github.com", 101, "acme", "widgets", "main"]);
  const repo = p.store.state.repositories[binding.repositoryId];
  assert.equal(repo.kind, "git");
  assert.equal(repo.name, "acme/widgets");
  assert.ok(repo.path.startsWith(join(realpathSync(DATA), "import", "data", "github")), "the managed clone lives in the data directory");
  const baseline = await fx.refOf(101, "main");
  assert.equal((await checkedGit(repo.path, "rev-parse", "HEAD")), baseline);
  assert.equal(binding.fetched?.commit, baseline);
  assert.deepEqual(fx.mintRequests.filter(r => r.repository_ids).map(r => [r.repository_ids, r.permissions]).at(-1),
    [[101], { metadata: "read", contents: "read" }], "the fetch token names the one repository and asks to read contents only");
  assert.equal((await git(repo.path, "config", "--get", "remote.origin.url")).stdout.trim(), "https://github.com/acme/widgets.git", "no credential in the clone's config");

  // importing again is the same binding
  const [again] = await p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101] }, ALICE);
  assert.equal(again.id, binding.id);

  // someone pushes to GitHub; planning fetches through the App and the plan pins that exact commit
  const moved = await fx.commitOnGitHub(101, "main", "readme.txt", "changed on GitHub");
  const initiative = await p.createInitiative("Pinned", "Add one file", [repo.id], "feature", { test: "test -f done.txt" });
  const plan = await p.planInitiative(initiative.id);
  assert.equal(plan.packages[0].spec.repositories[0].baseline, moved);
  const snapshot = p.store.state.snapshots[plan.packages[0].spec.repositories[0].snapshotId!];
  assert.equal(snapshot.commitSha, moved);
  assert.ok(p.ledger.query({}).some(e => e.eventType === "github.source.fetched" && (e.payload as any).commit === moved));
});

test("registration is checked with GitHub, an installation of another owner is refused, and the grant is compared with what Studio needs", { timeout: 60_000 }, async () => {
  const { fx, p, connection } = await connectedStudio(join(DATA, "register"));
  const before = Object.keys(p.store.state.githubApps).length;
  await assert.rejects(p.github.register({ appId: fx.app.id + 1, slug: "devstudio-other", privateKey: rsaKey().pem }, ALICE), /did not accept/);
  await assert.rejects(p.github.register({ appId: fx.app.id, slug: fx.app.slug, privateKey: "not a key" }, ALICE), /whole private key/);
  await assert.rejects(p.github.register({ appId: fx.app.id, slug: fx.app.slug, privateKey: fx.key.pem }, undefined), /signed-in person/);
  await assert.rejects(p.github.register({ appId: fx.app.id, slug: fx.app.slug, privateKey: fx.key.pem }, ALICE), /already connected/);
  assert.equal(Object.keys(p.store.state.githubApps).length, before, "nothing is stored when the check fails");
  assert.equal(p.secrets.list().filter(s => s.scope.kind === "connection").length, 2, "only the connected App's key and webhook secret");

  await assert.rejects(p.github.addInstallation(connection.id, 78, ALICE), /belongs to intruder, not acme/);
  assert.equal(p.store.state.githubInstallations[`${connection.id}:78`], undefined);
  await assert.rejects(p.github.addInstallation(connection.id, 12345, ALICE), /no such installation/);

  fx.install(79, "acme", [102], { metadata: "read", contents: "read" });
  const thin = await p.github.addInstallation(connection.id, 79, ALICE);
  // wave2-B1: the CI read permissions are asked for too; delivery comes first in the sentence
  assert.deepEqual(thin.missingPermissions, ["contents:write", "pull_requests:write", "actions:read", "checks:read", "statuses:read"]);
  assert.match(thin.detail!, /does not grant contents:write, pull_requests:write/);

  // an environment or runner cannot own the App's secrets, and does not list them
  assert.throws(() => p.secrets.set({ kind: "environment", id: "staging" }, PRIVATE_KEY, fx.key.pem, "alice"), /cannot be set for a environment/);
  assert.deepEqual(p.environments.view().secretNames.map(s => s.name), ["registry-token"]);
});

test("access to a repository outside the installation or not bound in Studio is denied, whatever an origin or a request names", { timeout: 120_000 }, async () => {
  const { fx, p, connection } = await connectedStudio(join(DATA, "deny"));
  const [binding] = await p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101] }, ALICE);
  await assert.rejects(p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [201] }, ALICE), /201 is not part of this GitHub App installation/);
  await assert.rejects(p.github.importRepositories({ connectionId: connection.id, installationId: 78, githubRepositoryIds: [201] }, ALICE), /not connected|belongs to intruder/);
  await assert.rejects(p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101], studioWorkspaceId: "elsewhere" }, ALICE), /unknown Studio workspace/);

  // a local repository whose origin names an App-managed repository: neither the App nor the legacy token reaches it
  const dir = join(DATA, "deny", "local");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "readme.txt"), "baseline");
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=f", "-c", "user.email=f@f.test", "commit", "-qm", "init"], ["remote", "add", "origin", "git@github.com:acme/widgets.git"]]) await checkedGit(dir, ...args);
  const local = await p.registerRepository(dir);
  await assert.rejects(p.github.fetchSource(local.id), /not bound to a GitHub App installation/);
  const { initiative, execution } = await runFixtureTask(p, local.id, "Origin names a bound repository");
  const batch = p.integration.enqueue(initiative.id, [execution.changeSetId!]);
  const previous = process.env.DEVSTUDIO_GITHUB_TOKEN;
  process.env.DEVSTUDIO_GITHUB_TOKEN = "legacy_token_that_must_not_be_used_0001";
  try {
    await assert.rejects(p.integration.process(batch.id, "pull-request"), /acme\/widgets is managed by the GitHub App, but this Studio repository is not bound/);
    execFileSync("git", ["-C", dir, "remote", "set-url", "origin", "https://github.com/acme/other.git"]);
    const second = p.integration.enqueue(initiative.id, [execution.changeSetId!]);
    await assert.rejects(p.integration.process(second.id, "pull-request"), /acme\/other is managed by the GitHub App/, "in the installation but not bound is not enough");
  } finally { if (previous === undefined) delete process.env.DEVSTUDIO_GITHUB_TOKEN; else process.env.DEVSTUDIO_GITHUB_TOKEN = previous; }
  assert.equal(fx.pushes.length, 0);

  // a stored target or request that names another repository: the binding decides, not the owner/name it carries
  const publisher = new GitHubAppPublisher(p.github, p.store, p.ledger, p.dataDir);
  const target = await publisher.targetFor(binding.repositoryId);
  assert.deepEqual([target.via, target.bindingId, target.githubRepositoryId], ["app", binding.id, 101]);
  const clone = p.store.state.repositories[binding.repositoryId].path;
  const head = await checkedGit(clone, "rev-parse", "HEAD");
  const branch = "devstudio/delivery/init-tamper";
  await assert.rejects(publisher.push({ checkout: clone, target: { ...target, githubRepositoryId: 102 }, branch, head }), /does not match the repository bound/);
  await assert.rejects(publisher.push({ checkout: clone, target: { ...target, bindingId: "BIND-forged" }, branch, head }), /names no GitHub binding/);
  await assert.rejects(publisher.push({ checkout: clone, target, branch: "main", head }), /Dev Studio delivery branch/);
  await publisher.push({ checkout: clone, target: { ...target, owner: "acme", repository: "other" }, branch, head });
  assert.equal(await fx.refOf(101, branch), head, "the bound repository got the branch");
  assert.equal(await fx.refOf(102, branch), undefined, "the repository the target named did not");
  // changing the managed clone's origin does not move delivery either
  await checkedGit(clone, "remote", "set-url", "origin", "https://github.com/acme/other.git");
  assert.equal((await publisher.targetFor(binding.repositoryId)).githubRepositoryId, 101);
});

test("installation tokens are scoped to the operation, cached until shortly before expiry, rotated with the key, and may be long", { timeout: 60_000 }, async () => {
  const { fx, p, connection } = await connectedStudio(join(DATA, "tokens"));
  const [binding] = await p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101] }, ALICE);
  const scope = { connectionId: connection.id, installationId: 77, operation: "fetch" as const, repositoryIds: [101] };
  const minted = p.github.broker.minted;
  const first = await p.github.broker.token(scope);
  assert.equal(await p.github.broker.token(scope), first, "cached");
  assert.equal(p.github.broker.minted, minted, "the import already minted this scope; nothing new");
  assert.ok(first.length > 256 && first.includes("."), "the fixture issues the longer token format");
  assert.ok(INSTALLATION_TOKEN.test(first));
  assert.doesNotMatch(first, /^[a-zA-Z0-9_-]{20,256}$/, "the legacy PAT predicate would have refused it");
  const [a, b] = await Promise.all([p.github.broker.token({ ...scope, operation: "push" }), p.github.broker.token({ ...scope, operation: "push" })]);
  assert.equal(a, b, "concurrent requests for one scope share one mint");
  assert.notEqual(a, first, "another operation gets another token");
  assert.deepEqual(fx.mintRequests.at(-1), { installationId: 77, repository_ids: [101], permissions: { metadata: "read", contents: "write" } });
  await assert.rejects(p.github.broker.token({ ...scope, repositoryIds: [] }), /needs a repository/);
  await assert.rejects(p.github.broker.token({ ...scope, repositoryIds: [201] }), /not part of the GitHub App installation/);

  // GitHub's expiry drives refresh: inside the margin a new token is minted
  fx.clock.now += 3600_000 - REFRESH_MARGIN_MS + 1000;
  const refreshed = await p.github.broker.token(scope);
  assert.notEqual(refreshed, first);
  assert.equal(await p.github.broker.token(scope), refreshed);

  // key rotation: a wrong key is refused before anything changes; the right one bumps the generation and drops cached tokens
  const generation = p.store.state.githubApps[connection.id].keyGeneration;
  await assert.rejects(p.github.setSecret(connection.id, PRIVATE_KEY, rsaKey().pem, ALICE), /did not accept/);
  assert.equal(p.store.state.githubApps[connection.id].keyGeneration, generation);
  const nextPem = fx.rotateKey();
  await assert.rejects(p.github.broker.token({ ...scope, operation: "pull-request" }), /did not accept the App's signature/, "GitHub no longer accepts the old key");
  await p.github.setSecret(connection.id, PRIVATE_KEY, nextPem, ALICE);
  assert.equal(p.store.state.githubApps[connection.id].keyGeneration, generation + 1);
  assert.equal(p.github.broker.cached, 0, "every cached token was dropped");
  const rotated = await p.github.broker.token(scope);
  assert.notEqual(rotated, refreshed);
  assert.equal((await p.github.fetchSource(binding.repositoryId)).commit, await fx.refOf(101, "main"), "work goes on with the new key");
  assert.ok(!p.ledger.query({}).some(e => JSON.stringify(e).includes(nextPem.split("\n")[1])), "the key is not in an event");

  // revoking forgets the secrets and the tokens, and stops every binding
  p.github.revoke(connection.id, ALICE);
  assert.equal(p.github.broker.cached, 0);
  assert.equal(p.secrets.list().filter(s => s.scope.kind === "connection").length, 0);
  assert.equal(p.store.state.repositoryBindings[binding.id].state, "revoked");
  await assert.rejects(p.github.broker.token(scope), /revoked/);
  await assert.rejects(p.github.fetchSource(binding.repositoryId), /Unbound|revoked/);
});

test("a repository removed from the installation, a suspended installation and an uninstalled App stop their bindings and credentials", { timeout: 60_000 }, async () => {
  const { fx, p, connection } = await connectedStudio(join(DATA, "removal"));
  const [widgets, other] = await p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101, 102] }, ALICE);
  await p.github.fetchSource(widgets.repositoryId);
  assert.ok(p.github.broker.cached > 0);

  fx.installations.get(77)!.repoIds.delete(101);
  await p.github.refresh(connection.id, ALICE);
  assert.equal(p.store.state.repositoryBindings[widgets.id].state, "unavailable");
  assert.match(p.store.state.repositoryBindings[widgets.id].reason!, /removed from the GitHub App installation/);
  assert.equal(p.store.state.repositoryBindings[other.id].state, "bound", "the other repository is untouched");
  await assert.rejects(p.github.fetchSource(widgets.repositoryId), /removed from the GitHub App installation/);
  const publisher = new GitHubAppPublisher(p.github, p.store, p.ledger, p.dataDir);
  await assert.rejects(publisher.targetFor(widgets.repositoryId), /removed from the GitHub App installation/);
  assert.ok(p.ledger.query({}).some(e => e.eventType === "github.repository.unavailable" && (e.payload as any).bindingId === widgets.id));

  // added back on GitHub (same numeric ID): the binding is usable again, under a rename if there was one
  fx.installations.get(77)!.repoIds.add(101);
  fx.repos.get(101)!.name = "gadgets";
  await p.github.refresh(connection.id, ALICE);
  assert.equal(p.store.state.repositoryBindings[widgets.id].state, "bound");
  assert.equal(p.store.state.repositoryBindings[widgets.id].name, "gadgets", "renames are followed by ID");
  await p.github.fetchSource(widgets.repositoryId);

  fx.installations.get(77)!.suspended = new Date(fx.clock.now).toISOString();
  await p.github.refresh(connection.id, ALICE);
  assert.equal(p.store.state.githubInstallations[`${connection.id}:77`].state, "suspended");
  assert.equal(p.github.broker.cached, 0, "a suspension drops the installation's tokens");
  for (const id of [widgets.id, other.id]) assert.match(p.store.state.repositoryBindings[id].reason!, /suspended/);
  await assert.rejects(p.github.fetchSource(other.repositoryId), /suspended/);

  fx.installations.delete(77);
  await p.github.refresh(connection.id, ALICE);
  assert.equal(p.store.state.githubInstallations[`${connection.id}:77`].state, "removed");
  await assert.rejects(p.github.fetchSource(other.repositoryId), /installation was removed/);
});

test("no key, webhook secret or installation token reaches an API response, an event, an error or the data directory", { timeout: 60_000 }, async () => {
  const { fx, p, connection } = await connectedStudio(join(DATA, "redaction"));
  const ADMIN = "synthetic_admin_token_for_loopback_tests_only_0002";
  const app = Fastify();
  installAccess(app, parseCredentials([{ id: "alice", role: "admin", token: ADMIN }, { id: "olivia", role: "operator", token: "synthetic_operator_token_for_loopback_tests_0002" }]));
  await registerRoutes(app, p);
  let leaked = "";
  app.get("/api/test/leak", async () => ({ text: `oops ${leaked}` }));
  const responses: string[] = [];
  const call = async (method: string, url: string, payload?: unknown, token = ADMIN) => {
    const res = await app.inject({ method: method as any, url, payload: payload as any, headers: { authorization: `Bearer ${token}` } });
    responses.push(res.body);
    return res;
  };
  const imported = await call("POST", "/api/github/import", { connectionId: connection.id, installationId: 77, githubRepositoryIds: [101] });
  assert.equal(imported.statusCode, 200, imported.body);
  assert.equal((await call("POST", "/api/github/import", { connectionId: connection.id, installationId: 77, githubRepositoryIds: [102] }, "synthetic_operator_token_for_loopback_tests_0002")).statusCode, 403, "importing is an admin change");
  const view = await call("GET", "/api/github/connections");
  assert.deepEqual(view.json().connections[0].secrets.map((s: any) => [s.name, s.set]), [["github-app-private-key", true], ["github-webhook-secret", true]]);
  assert.equal((await call("POST", `/api/github/connections/${connection.id}/refresh`)).statusCode, 200);
  assert.equal((await call("PUT", `/api/github/connections/${connection.id}/secrets/github-webhook-secret`, { value: `${WEBHOOK_VALUE}-2` })).statusCode, 200);
  assert.equal((await call("POST", "/api/github/import", { connectionId: connection.id, installationId: 77, githubRepositoryIds: [999] })).statusCode, 403);
  for (const url of ["/api/github/bindings", "/api/github/operations", "/api/repositories", "/api/events?limit=500", "/api/settings/environments"]) await call("GET", url);
  leaked = fx.issued.at(-1)!;
  assert.equal((await call("GET", "/api/test/leak")).json().text, "oops [secret]", "the response hook scrubs a token whatever produced it");
  responses.pop();

  const pemLines = fx.key.pem.split("\n").filter(line => line.length >= 32 && !line.startsWith("-----"));
  for (const value of [...fx.issued, ...pemLines, WEBHOOK_VALUE]) {
    assert.deepEqual(responses.filter(body => body.includes(value)), [], "no API response carries a secret");
    assert.deepEqual(filesContaining(p.dataDir, value), [], "no file in the data directory holds it in clear");
    assert.ok(!p.ledger.query({}).some(e => JSON.stringify(e).includes(value)), "no event carries it");
  }
  await app.close();
});

test("an import from a project adds the repository to that project, and a workspace or project Studio does not have is refused", { timeout: 60_000 }, async () => {
  const { p, connection } = await connectedStudio(join(DATA, "import-project"));
  const side = p.scope.createProject({ id: "side", name: "Side" }, "alice");
  const [binding] = await p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101], projectId: side.id }, ALICE);
  assert.equal(binding.studioWorkspaceId, "default", "the project's workspace");
  assert.ok(p.store.state.projects.side.repositoryIds.includes(binding.repositoryId), "the repository joins the project it was imported from");

  // importing the same repository from another project adds it there too, with the same binding
  p.scope.createProject({ id: "third", name: "Third" }, "alice");
  const [again] = await p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101], projectId: "third" }, ALICE);
  assert.equal(again.id, binding.id);
  assert.ok(p.store.state.projects.third.repositoryIds.includes(binding.repositoryId));

  await assert.rejects(p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [102], projectId: "nope" }, ALICE), /unknown project/);
  await assert.rejects(p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [102], studioWorkspaceId: "elsewhere" }, ALICE), /unknown Studio workspace/);
  p.scope.createWorkspace({ id: "elsewhere", name: "Elsewhere" }, "alice");
  await assert.rejects(p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [102], studioWorkspaceId: "elsewhere", projectId: "side" }, ALICE), /another Studio workspace/);
  assert.equal(Object.values(p.store.state.repositoryBindings).filter(b => b.githubRepositoryId === 102).length, 0, "nothing was bound by a refused import");
});

test("a repository bound in another Studio workspace is fetched and planned for that workspace's tasks only, and a failed import leaves no repository", { timeout: 120_000 }, async () => {
  const { fx, p, connection } = await connectedStudio(join(DATA, "import-workspace"));
  p.scope.createWorkspace({ id: "team-b", name: "Team B" }, "alice");
  p.scope.createProject({ id: "pb", name: "Team B project", studioWorkspaceId: "team-b" }, "alice");
  const [binding] = await p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101], projectId: "pb" }, ALICE);
  assert.equal(binding.studioWorkspaceId, "team-b");
  assert.equal(binding.fetched?.commit, await fx.refOf(101, "main"), "the import fetched through the binding in its own workspace");
  assert.ok(p.github.requireBinding(binding.repositoryId, "team-b"));
  assert.throws(() => p.github.requireBinding(binding.repositoryId, "default"), /another Studio workspace/);

  const moved = await fx.commitOnGitHub(101, "main", "readme.txt", "changed on GitHub");
  const task = await p.createInitiative("Team B task", "Add one file", [binding.repositoryId], "feature", { test: "test -f done.txt" }, undefined, undefined, undefined, undefined, "pb");
  const plan = await p.planInitiative(task.id);
  assert.equal(plan.packages[0].spec.repositories[0].baseline, moved, "planning fetched for the task's workspace");

  // the default branch is gone on GitHub, so the fetch fails: neither the repository nor its project membership stays behind
  const before = Object.keys(p.store.state.repositories).length;
  const empty = await fx.addRepo(103, "acme", "empty");
  await checkedGit(empty.bare, "update-ref", "-d", "refs/heads/main");
  fx.install(80, "acme", [103], { metadata: "read", contents: "write", pull_requests: "write" });
  await p.github.addInstallation(connection.id, 80, ALICE);
  await assert.rejects(p.github.importRepositories({ connectionId: connection.id, installationId: 80, githubRepositoryIds: [103], projectId: "pb" }, ALICE), /does not exist on GitHub/);
  assert.equal(Object.keys(p.store.state.repositories).length, before, "the failed import's repository was removed");
  assert.deepEqual(p.store.state.projects.pb.repositoryIds, [binding.repositoryId]);
  assert.equal(Object.values(p.store.state.repositoryBindings).filter(b => b.githubRepositoryId === 103).length, 0);
});

test("someone limited to another workspace sees no binding, installation repository or blocked delivery of this one", { timeout: 60_000 }, async () => {
  const { p, connection } = await connectedStudio(join(DATA, "github-scope"));
  const OUTSIDER = "synthetic_outsider_token_for_loopback_tests_0003";
  const ADMIN = "synthetic_admin_token_for_loopback_tests_only_0003";
  p.scope.createWorkspace({ id: "other", name: "Other" }, "alice");
  const app = Fastify();
  installAccess(app, parseCredentials([{ id: "alice", role: "admin", token: ADMIN }, { id: "outsider", role: "approver", workspaces: ["other"], token: OUTSIDER }]));
  await registerRoutes(app, p);
  const [binding] = await p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101] }, ALICE);
  const get = async (url: string, token: string) => (await app.inject({ url, headers: { authorization: `Bearer ${token}` } })).json();

  const mine = await get("/api/github/connections", ADMIN);
  assert.equal(mine.bindings.length, 1);
  assert.equal(mine.connections[0].installations.find((i: any) => i.installationId === 77).repositories.length, 2);
  const theirs = await get("/api/github/connections", OUTSIDER);
  assert.deepEqual(theirs.bindings, []);
  assert.ok(theirs.connections[0].installations.every((i: any) => i.repositories.length === 0), "no repository of an installation reaches another workspace");
  assert.deepEqual(await get("/api/github/bindings", OUTSIDER), []);

  // a blocked delivery's event carries the repository, so it stays in its workspace's stream
  p.ledger.emitEvent({ eventType: "github.operation.blocked", initiativeId: "-", payload: { bindingId: binding.id, repositoryId: binding.repositoryId, branch: "devstudio/delivery/x", detail: "moved" } });
  const events = await get("/api/events?limit=500", OUTSIDER);
  assert.ok(!(events.events ?? events).some((e: any) => e.eventType === "github.operation.blocked" || e.eventType === "github.repository.bound"));
});
