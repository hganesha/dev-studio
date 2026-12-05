import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureAcpAdapter, probeFixtureAcp } from "../adapters/harness-acp/adapter.ts";
import { AcpEvents } from "../adapters/harness-acp/events.ts";
import { NativeRuntimeAdapter } from "../adapters/runtime-native/index.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import type { AgentContextBundle, AgentEvent, ExecutionRequest, PhysicalRuntimePlan } from "../packages/contracts/index.ts";
import { checkedGit } from "../packages/common/fsutil.ts";

async function start(t: TestContext, fixture: object, drainMs = 2000, opts: { approvals?: boolean; output?: "change" | "report" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "studio-acp-"));
  const adapter = fixtureAcpAdapter({ drainMs, graceMs: 300 });
  // a harness that declares no approvals: nobody can answer an approval card
  if (opts.approvals === false) (adapter as unknown as { acp: { cli: { capabilities: { supports: { approvals: boolean } } } } }).acp.cli.capabilities.supports.approvals = false;
  const real = new NativeRuntimeAdapter(new ArtifactStore(join(dir, ".devstudio", "artifacts")));
  const rt = await real.provision({} as PhysicalRuntimePlan, dir);
  t.after(async () => { await real.release(rt); rmSync(dir, { recursive: true, force: true }); });
  await checkedGit(dir, "init", "-q");
  writeFileSync(join(dir, ".gitignore"), ".devstudio/\n");
  await checkedGit(dir, "add", ".gitignore");
  await checkedGit(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", "commit", "-qm", "base");
  const context = { workPackage: { metadata: { id: "WP-1" }, spec: { title: "fixture", scope: { writable: ["**"], protected: [] }, output: opts.output ?? "change",
    execution: { fixture: { stepDelayMs: 5, ...fixture } } } }, renderedBrief: { text: "Implement the fixture" } } as unknown as AgentContextBundle;
  await real.hydrate(rt, { contextBundle: context, instructionFiles: {} });
  const launch = await adapter.prepare(context, rt);
  const handle = await adapter.start({ execution: { agent: { harness: "fixture" } } as ExecutionRequest, context, launch, runtime: rt }, real);
  return { rt, adapter, handle, real };
}
test("ACP fixture negotiates, normalizes events, answers permissions and drains nested sessions before collecting the diff", { timeout: 8000 }, async t => {
  assert.equal((await probeFixtureAcp()).version, "1.0.0");
  const { adapter, handle, rt, real } = await start(t, { acp: { permissions: true, children: true }, edits: [{ path: "notes.txt", content: "hello\n" }] });
  const events: AgentEvent[] = [];
  for await (const e of adapter.events(handle)) {
    events.push(e);
    if (e.type === "interaction.requested") {
      const [pending] = adapter.pendingInteractions(handle);
      assert.equal(pending.kind, "approval");
      if (!(e.data as any).subagent) await adapter.steer(handle, "check tests");
      await adapter.respond(handle, pending.id, { kind: "approval", decision: "approve" });
      await assert.rejects(adapter.respond(handle, pending.id, { kind: "approval", decision: "approve" }), /no longer pending/);
    }
  }
  assert.equal((await adapter.inspect(handle)).state, "completed");
  assert.equal((await real.inspect(rt)).alive, false);
  const data = (type: string) => events.filter(e => e.type === type).map(e => e.data as any);
  assert.deepEqual(data("session.started")[0].agentInfo, { name: "devstudio-fixture", version: "1.0.0" });
  assert.equal(data("session.started")[0].protocolVersion, 1);
  assert.deepEqual(events.filter(e => e.text?.includes("fixture agent")).map(e => e.text), ["fixture agent starting WP-1: fixture"]);
  assert.ok(data("message").some(d => d.plan?.[0]?.priority === "high"));
  assert.deepEqual(data("message").filter(d => d.availableCommands && !d.subagent).map(d => d.availableCommands.map((c: any) => c.name)), [["inspect"], ["inspect", "verify"]]);
  assert.deepEqual(data("message").find(d => d.availableCommands && d.subagent?.id === "review").availableCommands.map((c: any) => c.name), ["summarize"]);
  assert.deepEqual(data("tool.completed").find(d => d.toolCallId === "edit-0").paths, ["notes.txt"]);
  assert.ok(data("tool.started").some(d => d.subagent?.id === "research"));
  assert.ok(events.some(e => e.text === "received steering: check tests"));
  assert.ok(events.some(e => e.text === "Parent received child result" && !(e.data as any).subagent));
  assert.ok(events.some(e => e.text === "Late child result: id-allow_once" && (e.data as any).subagent.parentId === "research"));
  assert.deepEqual(data("interaction.resolved").map(d => [d.decidedBy, d.decision]), [
    ["policy", "allow_once"], ["policy", "reject_once"], ["human", "allow_once"], ["human", "allow_once"],
  ]);
  const credits = (amount: number) => ({ amount, currency: "credits" });
  const usage = data("completed")[0].acpUsage;
  assert.deepEqual(usage.totalCost, credits(3), "root cost already includes both descendants");
  assert.deepEqual(usage.sessions, [
    { sessionId: "fixture-root", used: 100, size: 1024, cost: credits(3) },
    { sessionId: "research", parentSessionId: "fixture-root", used: 60, size: 512, cost: credits(2) },
    { sessionId: "review", parentSessionId: "research", used: 20, size: 256, cost: credits(1) },
  ]);
  assert.deepEqual(data("message").find(d => d.availableCommands?.length === 1).usage.cost, credits(1));
  assert.deepEqual((await adapter.collect(handle, rt)).changedFiles, ["notes.txt"]);
  assert.equal(readFileSync(join(rt.workspacePath, "notes.txt"), "utf8"), "hello\n");
});
for (const reason of ["refusal", "max_tokens", "max_turn_requests"]) {
  test("ACP maps " + reason, async t => {
    const { adapter, handle } = await start(t, { acp: { stopReason: reason } });
    const events = [];
    for await (const e of adapter.events(handle)) events.push(e);
    assert.equal((await adapter.inspect(handle)).state, "failed");
    assert.ok(events.some(e => e.type === "error" && e.text?.includes(reason)));
  });
}
test("ACP fails a turn the agent cancelled on its own; only a Studio cancel is a cancellation", async t => {
  const { adapter, handle, rt, real } = await start(t, { acp: { stopReason: "cancelled" } });
  const events: AgentEvent[] = [];
  for await (const e of adapter.events(handle)) events.push(e);
  const status = await adapter.inspect(handle);
  assert.equal(status.state, "failed");
  assert.equal(status.detail, "the agent cancelled its own turn");
  assert.ok(events.some(e => e.type === "error" && e.text === "the agent cancelled its own turn"));
  assert.equal((await real.inspect(rt)).alive, false);
});
for (const interrupt of [false, true]) {
  test("ACP cancels a pending permission " + (interrupt ? "and prompts with steering" : "before exit"), async t => {
    const { adapter, handle } = await start(t, { acp: { permissions: true }, hangSeconds: 20 });
    const events = [];
    for await (const e of adapter.events(handle)) {
      events.push(e);
      if (e.type === "interaction.requested") {
        if (interrupt) await adapter.steer(handle, "new task", true);
        else await adapter.cancel(handle);
      }
    }
    assert.deepEqual(adapter.pendingInteractions(handle), []);
    assert.ok(events.some(e => e.type === "interaction.resolved" && (e.data as any).decision === "cancelled"));
    const status = await adapter.inspect(handle);
    // The fixture rejects a `cancelled` permission reply that reaches it before session/cancel.
    assert.doesNotMatch(status.detail ?? "", /protocol violation/);
    assert.ok(!events.some(e => e.text?.startsWith("Review fixture action: ")), "the agent did not take the cancelled reply as a single rejection");
    assert.equal(status.state, interrupt ? "completed" : "cancelled");
    if (interrupt) assert.ok(events.some(e => e.text === "received steering: new task"));
  });
}
test("ACP interrupt-and-steer fails the session when the agent never stops its turn", { timeout: 8000 }, async t => {
  const { adapter, handle, rt, real } = await start(t, { acp: { ignoreCancel: true }, hangSeconds: 20 });
  const begun = Date.now();
  let interrupted = false;
  for await (const e of adapter.events(handle)) {
    if (e.type === "message" && !interrupted) {
      interrupted = true;
      await adapter.steer(handle, "new task", true);
    }
  }
  assert.ok(interrupted);
  const status = await adapter.inspect(handle);
  assert.equal(status.state, "failed");
  assert.match(status.detail!, /did not stop its turn within 300 ms of an interrupt/);
  assert.ok(Date.now() - begun < 5000, "bounded by the grace period, not the execution timeout");
  assert.equal((await real.inspect(rt)).alive, false);
});
test("ACP rejects undecided permissions when no one can answer, and records why", async t => {
  const { adapter, handle } = await start(t, { acp: { permissions: true } }, 2000, { approvals: false });
  const events: AgentEvent[] = [];
  for await (const e of adapter.events(handle)) events.push(e);
  assert.equal((await adapter.inspect(handle)).state, "completed");
  assert.ok(!events.some(e => e.type === "interaction.requested"), "no approval card is raised");
  const resolved = events.filter(e => e.type === "interaction.resolved").map(e => e.data as any);
  assert.deepEqual(resolved.map(d => [d.decidedBy, d.decision, d.rule]), [
    ["policy", "allow_once", "allowed kind: read"], ["policy", "reject_once", "denied kind: fetch"], ["policy", "reject_once", "no one can answer"],
  ]);
  assert.ok(events.some(e => e.text === "Review fixture action: id-reject_once"));
});
test("ACP drain deadline fails a session whose nested child never confirms completion", async t => {
  const { adapter, handle, rt, real } = await start(t, { acp: { children: true, stalledChild: true } }, 200);
  for await (const e of adapter.events(handle)) {
    if (e.type === "interaction.requested") await adapter.respondToApproval(adapter.pendingInteractions(handle)[0].id, "deny");
  }
  assert.equal((await adapter.inspect(handle)).state, "failed");
  assert.match((await adapter.inspect(handle)).detail!, /drain deadline/);
  assert.equal((await real.inspect(rt)).alive, false);
});
test("child identity is connection-scoped and cannot be reparented", () => {
  const events = new AcpEvents(() => {}, true);
  events.root = "root";
  events.update("root", { sessionUpdate: "subagent_update", sessionId: "a" });
  events.update("a", { sessionUpdate: "subagent_update", sessionId: "b" });
  assert.equal(events.busy, true);
  assert.throws(() => events.update("b", { sessionUpdate: "subagent_update", sessionId: "a" }), /changed parent/);
  assert.throws(() => events.update("b", { sessionUpdate: "subagent_update", sessionId: "root" }), /ancestry/);
});

test("ACP preserves per-session context compaction and unknown tree cost", () => {
  const log: AgentEvent[] = [];
  const events = new AcpEvents(e => log.push(e), true);
  events.root = "root";
  events.update("root", { sessionUpdate: "subagent_update", sessionId: "child" });
  const update = (id: string, used: unknown, cost?: unknown) => events.update(id, { sessionUpdate: "usage_update", size: 80, used, cost });
  update("root", 77);
  update("child", 20, { amount: 0.25, currency: "USD" });
  update("root", 32);
  update("root", "malformed", { amount: 1, currency: "USD" });
  events.flush();
  assert.deepEqual(events.usageEvidence(), { sessions: [
    { sessionId: "root", used: 32, size: 80 },
    { sessionId: "child", parentSessionId: "root", used: 20, size: 80, cost: { amount: 0.25, currency: "USD" } },
  ] });
  assert.equal(log.filter(e => (e.data as { usage?: unknown }).usage).length, 2, "trailing usage reaches the event stream");
});

test("session-directed ACP wire updates preserve participants and replace or append message content in each transcript", async () => {
  const { JsonRpcPeer } = await import("../adapters/harness-common/jsonrpc.ts");
  const log: AgentEvent[] = [];
  const events = new AcpEvents(event => log.push(event), true);
  events.root = "parent";
  const peer = new JsonRpcPeer({ name: "ACP test", jsonrpc: true, write: async () => {}, onRequest: () => {},
    onNotification: (method, p) => { if (method === "session/update" && events.knows(p.sessionId)) events.update(p.sessionId, p.update as Record<string, unknown>); } });
  const send = (sessionId: string, update: object) => peer.receive(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } }));
  const text = (text: string) => ({ type: "text", text });
  send("parent", { sessionUpdate: "subagent_update", sessionId: "child" });
  const message = { sessionUpdate: "session_message", messageId: "received-1" };
  const chunk = { ...message, sessionUpdate: "session_message_chunk" };
  send("child", { ...message, senderSessionId: "parent", recipientSessionId: "child" });
  send("child", { ...chunk, content: text("Look ") });
  send("child", { ...message, content: [text("Check "), text("the files")] });
  send("child", { ...chunk, content: text(".") });
  events.flush();
  send("child", { ...message, content: [text("Check the files.")] });
  events.flush();
  send("child", { ...chunk, content: text(" Then report.") });
  events.flush();
  send("child", { ...message, senderSessionId: null, senderMessageId: "sent-4" });
  events.flush();
  send("child", { ...message, content: null });
  send("parent", { ...message, content: [text("Independent view")] });
  events.flush();

  const messages = log.filter(e => (e.data as any).sessionUpdate === "session_message");
  assert.deepEqual(messages.map(e => [e.text, (e.data as any).contentChange]), [
    ["Check the files.", "replace"], [" Then report.", "append"], ["", "unchanged"], ["", "replace"], ["Independent view", "replace"],
  ]);
  const data = messages.map(e => e.data as any);
  assert.ok(data.every(d => d.messageId === "received-1"));
  assert.ok(data.slice(0, 4).every(d => d.sessionId === "child" && d.recipientSessionId === "child" && d.subagent.parentId === "parent"));
  assert.equal(data[1].senderSessionId, "parent");
  assert.equal(data[2].senderMessageId, "sent-4");
  assert.equal(data[2].senderSessionId, undefined);
  assert.equal(data[4].recipientSessionId, undefined);
});
