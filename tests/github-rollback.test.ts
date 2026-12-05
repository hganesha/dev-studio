import "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { GitHubPublisher } from "../packages/integration-engine/github.ts";

// GitHubPublisher.rollback against a small in-memory model of the GitHub REST endpoints it uses (refs and pull requests).
// It exercises the publisher's own code and URLs; it is not the real service.

const TOKEN = "fixture_credential_not_for_a_live_forge";
const target = { owner: "example", repository: "sample", base: "main" };
const branch = "devstudio/delivery/init-abc";
const OLD = "a".repeat(40), HEAD = "b".repeat(40), OTHER = "c".repeat(40);

function forge(initial: { ref?: string; pulls?: { number: number; state: string; body: string }[] } = {}, faults: { closeStatus?: number; deleteStatus?: number } = {}) {
  const state = { ref: initial.ref as string | undefined, pulls: initial.pulls ?? [], calls: [] as string[] };
  const fetcher: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    const method = options?.method ?? "GET";
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(new Headers(options?.headers).get("authorization"), `Bearer ${TOKEN}`);
    state.calls.push(`${method} ${url.pathname.replace("/repos/example/sample", "")}`);
    const body = options?.body ? JSON.parse(String(options.body)) : undefined;
    if (url.pathname.endsWith(`/git/refs/heads/${branch}`)) {
      if (method === "GET") return state.ref ? Response.json({ object: { sha: state.ref } }) : Response.json({}, { status: 404 });
      if (method === "PATCH") { state.ref = body.sha; return Response.json({}); }
      if (method === "DELETE") { if (faults.deleteStatus) return Response.json({}, { status: faults.deleteStatus }); state.ref = undefined; return new Response(null, { status: 204 }); }
    }
    const pull = url.pathname.match(/\/pulls\/(\d+)$/);
    if (pull) {
      const found = state.pulls.find(p => p.number === Number(pull[1]));
      if (!found) return Response.json({}, { status: 404 });
      if (method === "GET") return Response.json(found);
      if (method === "PATCH") { if (faults.closeStatus) return Response.json({}, { status: faults.closeStatus }); found.state = body.state; return Response.json(found); }
    }
    return Response.json({}, { status: 404 });
  };
  return { state, publisher: new GitHubPublisher(() => TOKEN, fetcher) };
}
const open = (n: number, head = HEAD) => ({ number: n, state: "open", body: `Dev Studio validated commit \`${head}\`. Review the diff.` });

test("a delivery that created the branch and the draft is undone by closing the draft and deleting the branch", async () => {
  const { state, publisher } = forge({ ref: HEAD, pulls: [open(7)] });
  await publisher.rollback({ target, branch, head: HEAD, number: 7, created: true });
  assert.equal(state.ref, undefined);
  assert.equal(state.pulls[0].state, "closed");
  assert.ok(state.calls.indexOf("PATCH /pulls/7") < state.calls.indexOf(`DELETE /git/refs/heads/${branch}`), "the draft is closed before the branch goes");
});

test("a branch that existed before is put back, and a draft that was already there stays open", async () => {
  const { state, publisher } = forge({ ref: HEAD, pulls: [{ number: 3, state: "open", body: "older delivery" }] });
  await publisher.rollback({ target, branch, head: HEAD, number: 3, previous: OLD, created: false });
  assert.equal(state.ref, OLD);
  assert.equal(state.pulls[0].state, "open");
  assert.ok(!state.calls.includes("PATCH /pulls/3"));
});

test("a draft we opened on an existing branch is closed and the branch restored", async () => {
  const { state, publisher } = forge({ ref: HEAD, pulls: [open(4)] });
  await publisher.rollback({ target, branch, head: HEAD, number: 4, previous: OLD, created: true });
  assert.equal(state.ref, OLD);
  assert.equal(state.pulls[0].state, "closed");
});

test("when the note of who opened the draft was lost, the draft is recognised by the commit it names", async () => {
  const ours = forge({ ref: HEAD, pulls: [open(5)] });
  await ours.publisher.rollback({ target, branch, head: HEAD, number: 5, previous: OLD });
  assert.equal(ours.state.pulls[0].state, "closed", "it was opened for this commit");
  assert.equal(ours.state.ref, OLD);
  const theirs = forge({ ref: HEAD, pulls: [open(6, OTHER)] });
  await theirs.publisher.rollback({ target, branch, head: HEAD, number: 6, previous: OLD });
  assert.equal(theirs.state.pulls[0].state, "open", "an older request is left alone");
});

test("a branch that someone else moved is left exactly as it is", async () => {
  const { state, publisher } = forge({ ref: OTHER, pulls: [open(8)] });
  await assert.rejects(publisher.rollback({ target, branch, head: HEAD, number: 8, created: true }), /changed after publication/);
  assert.equal(state.ref, OTHER);
  assert.equal(state.pulls[0].state, "open");
  assert.deepEqual(state.calls.filter(c => !c.startsWith("GET")), []);
});

test("a branch that is already gone only needs the draft closed; one that should have been restored is reported", async () => {
  const gone = forge({ pulls: [open(9)] });
  await gone.publisher.rollback({ target, branch, head: HEAD, number: 9, created: true });
  assert.equal(gone.state.pulls[0].state, "closed");
  const lost = forge({});
  await assert.rejects(lost.publisher.rollback({ target, branch, head: HEAD, previous: OLD }), /it was not restored/);
});

test("if the draft cannot be closed the branch is not deleted", async () => {
  const { state, publisher } = forge({ ref: HEAD, pulls: [open(10)] }, { closeStatus: 500 });
  await assert.rejects(publisher.rollback({ target, branch, head: HEAD, number: 10, created: true }), /could not close draft pull request #10/);
  assert.equal(state.ref, HEAD);
});

test("an undo that is repeated, or races a deletion, is harmless; real failures are reported", async () => {
  const again = forge({ ref: HEAD, pulls: [open(11)] });
  await again.publisher.rollback({ target, branch, head: HEAD, number: 11, created: true });
  await again.publisher.rollback({ target, branch, head: HEAD, number: 11, created: true });
  assert.equal(again.state.ref, undefined);
  const raced = forge({ ref: HEAD }, { deleteStatus: 422 });
  await raced.publisher.rollback({ target, branch, head: HEAD });
  const broken = forge({ ref: HEAD }, { deleteStatus: 500 });
  await assert.rejects(broken.publisher.rollback({ target, branch, head: HEAD }), /could not delete the delivery branch \(HTTP 500\)/);
});

test("rollback only ever touches a Dev Studio delivery branch", async () => {
  const { state, publisher } = forge({ ref: HEAD });
  await assert.rejects(publisher.rollback({ target, branch: "main", head: HEAD }), /Dev Studio delivery branch/);
  await assert.rejects(publisher.rollback({ target, branch: "feature/mine", head: HEAD }), /Dev Studio delivery branch/);
  assert.deepEqual(state.calls, []);
});
