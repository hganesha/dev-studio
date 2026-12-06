import { DATA } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Fastify from "fastify";
import { createPlatform, type Platform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { checkedGit } from "../packages/common/fsutil.ts";
import type { ExecutionPlan } from "../packages/contracts/index.ts";
import type { PlanProposer, PlanProposerInput } from "../packages/planning-engine/plan-proposer.ts";
import { MessagesPlanProposer, redactPlanningText, ResponsesPlanProposer } from "../packages/planning-engine/api-plan-proposer.ts";

/**
 * wave3-B3: direct API planning. Local synthetic Responses (OpenAI) and Messages (Anthropic) servers stand in for the
 * providers; the platform's model fetcher sends `https://api.openai.com` and `https://api.anthropic.com` to them, so nothing
 * here reaches a real provider. Covers streaming, errors, a timeout, a reply validation rejects, harness fallback, checks
 * before any request, redaction, and two projects in one workspace planning on different connections.
 */
const OPENAI_KEY = "sk-proj-fixtureOPENAIkey0123456789abcdef";
const ANTHROPIC_KEY = "sk-ant-fixtureANTHROPICkey0123456789abcdef";
/** A value Studio holds as an environment secret, pasted into a request by mistake. */
const STORED_SECRET = "regtok-STORED-SECRET-5f4e3d2c1b";
/** A credential-shaped value Studio does not hold. */
const SHAPED_SECRET = "ghp_abcdefghijklmnopqrstuvwxyz0123456789AB";
const keyFile = () => join(mkdtempSync(join(tmpdir(), "devstudio-key-")), "secrets.key");

const PLAN = JSON.stringify({ rationale: "Rounding first, then formatting that uses it.", packages: [
  { id: "WP-01", title: "Add a rounding helper", objective: "Add round2 to src/money.js with a test.", writable: ["src/money.js", "test/money.test.js"], dependsOn: [], complexity: "low", complexityReason: "One small function." },
  { id: "WP-02", title: "Format totals", objective: "Format totals in src/format.js with round2.", writable: ["src/format.js"], dependsOn: ["WP-01"], complexity: "medium", complexityReason: "Uses the helper." },
] });
const NOT_A_PLAN = JSON.stringify({ rationale: "nothing to do", packages: [] });
/** Pieces of a text, for streaming it in several deltas. */
const pieces = (text: string, n = 5) => Array.from({ length: n }, (_, i) => text.slice(Math.floor(i * text.length / n), Math.floor((i + 1) * text.length / n)));

interface Seen { path: string; headers: IncomingMessage["headers"]; body: any }
/** A synthetic provider: `/v1/models` for the connection test, and the planning endpoint, which answers by the model asked for. */
function provider(kind: "openai" | "anthropic") {
  const seen: Seen[] = [];
  const sockets = new Set<import("node:net").Socket>();
  const sse = (res: ServerResponse, events: [string, unknown][]) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [event, data] of events) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    res.end();
  };
  const server: Server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    seen.push({ path: req.url ?? "", headers: req.headers, body });
    const authorized = kind === "openai" ? req.headers.authorization === `Bearer ${OPENAI_KEY}` : req.headers["x-api-key"] === ANTHROPIC_KEY;
    if (!authorized) { res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "bad key" } })); return; }
    if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
      const models = kind === "openai" ? ["gpt-plan", "gpt-json", "gpt-limit", "gpt-slow", "gpt-bad"] : ["claude-plan", "claude-overloaded"];
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: models.map(id => ({ id })) }));
      return;
    }
    const model = body?.model as string;
    if (kind === "openai" && req.url === "/v1/responses") {
      const response = (status: string, text?: string) => ({ id: "resp_fixture", model: `${model}-2026-11-01`, status,
        output: text === undefined ? [] : [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] });
      if (model === "gpt-plan" || model === "gpt-bad") {
        const text = model === "gpt-plan" ? PLAN : NOT_A_PLAN;
        return sse(res, [["response.created", { type: "response.created", response: response("in_progress") }],
          ...pieces(text).map(delta => ["response.output_text.delta", { type: "response.output_text.delta", delta }] as [string, unknown]),
          ["response.completed", { type: "response.completed", response: response("completed", text) }]]);
      }
      if (model === "gpt-json") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(response("completed", PLAN))); return; }
      if (model === "gpt-limit") {
        // the provider echoes the key it was sent, to prove Studio scrubs what it keeps
        res.writeHead(429, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: `Rate limit reached for key ${OPENAI_KEY}` } }));
        return;
      }
      if (model === "gpt-slow") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: response("in_progress") })}\n\n`);
        return; // and never another byte
      }
    }
    if (kind === "anthropic" && req.url === "/v1/messages") {
      const start: [string, unknown] = ["message_start", { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", model: `${model}-20261101`, content: [] } }];
      if (model === "claude-plan") {
        return sse(res, [start, ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }], ["ping", { type: "ping" }],
          ...pieces("```json\n" + PLAN + "\n```").map(text => ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }] as [string, unknown]),
          ["content_block_stop", { type: "content_block_stop", index: 0 }],
          ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 300 } }], ["message_stop", { type: "message_stop" }]]);
      }
      if (model === "claude-overloaded") return sse(res, [start, ["error", { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]]);
    }
    res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: `no model ${model}` } }));
  });
  server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  return { seen, server, sockets,
    planning: () => seen.filter(s => s.path === (kind === "openai" ? "/v1/responses" : "/v1/messages")),
    async start() { await new Promise<void>(ok => server.listen(0, "127.0.0.1", ok)); return `http://127.0.0.1:${(server.address() as { port: number }).port}`; },
    stop() { for (const socket of sockets) socket.destroy(); server.close(); } };
}

/** Records every harness request; answers with the plan, so a fallback to the harness route is visible. */
class FixtureHarness implements PlanProposer {
  calls: PlanProposerInput[] = [];
  async propose(input: PlanProposerInput) { this.calls.push(input); return { raw: PLAN, via: "fixture-harness" }; }
}

async function repoIn(p: Platform, root: string, name: string) {
  const path = join(root, name);
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name, version: "1.0.0", scripts: { test: "node --test" } }),
    "src/money.js": "exports.total = (a, b) => a + b;\n", "src/format.js": "exports.format = n => String(n);\n",
    "test/money.test.js": "require('../src/money.js');\n", "config/AKIAIOSFODNN7EXAMPLE.json": "{}\n",
  };
  for (const [file, content] of Object.entries(files)) { mkdirSync(dirname(join(path, file)), { recursive: true }); writeFileSync(join(path, file), content); }
  await checkedGit(path, "init", "-q", "-b", "main");
  await checkedGit(path, "add", "-A");
  await checkedGit(path, "-c", "user.name=fixture", "-c", "user.email=fixture@local", "commit", "-qm", "baseline");
  const repo = await p.registerRepository(path, name);
  await p.inspectRepository(repo.id);
  return repo;
}

function filesUnder(dir: string): { path: string; text: string }[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [{ path, text: readFileSync(path).toString("latin1") }];
  });
}

test("API planning: streaming, errors, a timeout, validation, fallback, checks before any request, redaction, and two projects on two connections",
  { timeout: 180_000 }, async t => {
    const saved = { harness: process.env.DEVSTUDIO_PLANNER_HARNESS, timeout: process.env.DEVSTUDIO_PLANNER_TIMEOUT_MS };
    delete process.env.DEVSTUDIO_PLANNER_HARNESS; delete process.env.DEVSTUDIO_PLANNER_TIMEOUT_MS;
    const openai = provider("openai"), anthropic = provider("anthropic");
    const origins = { openai: await openai.start(), anthropic: await anthropic.start() };
    const outbound: string[] = [];
    const fetcher = (async (url: string | URL, init?: RequestInit) => {
      const target = String(url).replace("https://api.openai.com", origins.openai).replace("https://api.anthropic.com", origins.anthropic);
      if (!target.startsWith("http://127.0.0.1:")) throw new Error(`the test reached for ${target}`);
      outbound.push(target);
      return fetch(target, init);
    }) as typeof fetch;
    const harness = new FixtureHarness();
    const dataDir = join(DATA, "api-planning");
    const p = await createPlatform({ dataDir, reconcile: false, secretsKeyFile: keyFile(), planProposer: harness, modelFetcher: fetcher });
    const app = Fastify();
    await registerRoutes(app, p);
    const bodies: string[] = [];
    const call = async (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => {
      const res = await app.inject({ method, url, ...(payload !== undefined && { payload: payload as object }) });
      bodies.push(res.body);
      return { status: res.statusCode, body: res.body ? res.json<any>() : undefined };
    };
    t.after(async () => {
      await app.close(); openai.stop(); anthropic.stop(); p.stopHeartbeat();
      for (const [name, value] of [["DEVSTUDIO_PLANNER_HARNESS", saved.harness], ["DEVSTUDIO_PLANNER_TIMEOUT_MS", saved.timeout]] as const) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    });

    // two projects in one workspace, each with its own repository and its own connection
    const root = mkdtempSync(join(DATA, "api-planning-repos-"));
    const alphaRepo = await repoIn(p, root, "alpha-app"), betaRepo = await repoIn(p, root, "beta-app");
    for (const [id, repo] of [["alpha", alphaRepo], ["beta", betaRepo]] as const) {
      assert.equal((await call("POST", "/api/projects", { id, name: id[0].toUpperCase() + id.slice(1), repositoryIds: [repo.id] })).status, 201);
    }
    const connect = async (name: string, provider: "openai" | "anthropic", key: string) => {
      const created = await call("POST", "/api/model-connections", { name, provider, key });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const probed = await call("POST", `/api/model-connections/${created.body.id}/probe`);
      assert.equal(probed.body.probe.ok, true, JSON.stringify(probed.body));
      return created.body.id as string;
    };
    const openaiId = await connect("OpenAI planning", "openai", OPENAI_KEY);
    const anthropicId = await connect("Anthropic planning", "anthropic", ANTHROPIC_KEY);
    p.secrets.set({ kind: "environment", id: "workstation" }, "registry-token", STORED_SECRET, "tester");

    const route = async (project: string, value: unknown) => {
      const current = await call("GET", `/api/scopes/project/${project}/settings`);
      return call("PUT", `/api/scopes/project/${project}/settings`, { revision: current.body.revision, ...(value === null ? { clear: ["plannerRoute"] } : { set: { plannerRoute: value, decompose: true } }) });
    };
    const plan = async (project: string, repoId: string, objective = "Add a rounding helper and use it when formatting totals.") => {
      const created = await call("POST", "/api/initiatives", { title: "Rounding", objective, repositoryIds: [repoId], workflow: "feature", projectId: project });
      assert.equal(created.status, 200, JSON.stringify(created.body));
      const planned = await call("POST", `/api/initiatives/${created.body.id}/plan`, {});
      assert.equal(planned.status, 200, JSON.stringify(planned.body));
      return planned.body as ExecutionPlan;
    };
    const decisions = (plan: ExecutionPlan) => plan.solutionDesign.decisions.join("\n");

    await t.test("a route is checked as it is saved: an unknown connection, a bad shape or a harness Studio does not plan with is refused", async () => {
      assert.equal((await route("alpha", { kind: "api", connectionId: "mc-none", model: "gpt-plan" })).status, 400);
      assert.equal((await route("alpha", { kind: "api", connectionId: openaiId })).status, 400, "a model is required");
      assert.equal((await route("alpha", { kind: "api", connectionId: openaiId, model: "gpt-plan", key: "x" })).status, 400, "no other fields");
      assert.equal((await route("alpha", { kind: "harness", harness: "opencode" })).status, 400);
      assert.equal((await route("alpha", { kind: "api", connectionId: openaiId, model: "gpt-plan" })).status, 200);
      assert.equal((await route("beta", { kind: "api", connectionId: anthropicId, model: "claude-plan" })).status, 200);
    });

    await t.test("before planning, Studio says where the snapshot goes and what is sent; never the key", async () => {
      const described = await call("GET", "/api/projects/alpha/planner-route");
      assert.equal(described.status, 200);
      assert.equal(described.body.kind, "api");
      assert.equal(described.body.connection.origin, "https://api.openai.com");
      assert.equal(described.body.connection.api, "Responses API");
      assert.equal(described.body.model, "gpt-plan");
      assert.match(described.body.sends.join(" "), /file paths/);
      assert.match(described.body.withheld.join(" "), /no tools/);
      assert.equal((await call("GET", "/api/projects/beta/planner-route")).body.connection.api, "Messages API");
      assert.equal((await call("GET", "/api/projects/default/planner-route")).body.kind, "harness", "a project without a route plans as before");
    });

    let alphaPlan: ExecutionPlan, betaPlan: ExecutionPlan;
    await t.test("two projects in one workspace plan on different connections, each streamed, with no tools", async () => {
      alphaPlan = await plan("alpha", alphaRepo.id, `Add a rounding helper and use it when formatting totals. Registry token ${STORED_SECRET}, and my token ${SHAPED_SECRET}.`);
      betaPlan = await plan("beta", betaRepo.id);
      assert.equal(alphaPlan.packages.length, 2, decisions(alphaPlan));
      assert.equal(betaPlan.packages.length, 2, decisions(betaPlan));
      assert.deepEqual(alphaPlan.plannerRoute, { kind: "api", source: "project", connectionId: openaiId, model: "gpt-plan", provider: "openai",
        origin: "https://api.openai.com", reportedModel: "gpt-plan-2026-11-01" });
      assert.equal(betaPlan.plannerRoute?.connectionId, anthropicId);
      assert.equal(betaPlan.plannerRoute?.reportedModel, "claude-plan-20261101");
      assert.match(alphaPlan.planner, /openai Responses API \(gpt-plan-2026-11-01\)/);
      assert.match(betaPlan.planner, /anthropic Messages API/);
      assert.equal(harness.calls.length, 0, "no harness was asked");

      const [responses] = openai.planning(), [messages] = anthropic.planning();
      assert.equal(openai.planning().length, 1); assert.equal(anthropic.planning().length, 1);
      for (const sent of [responses.body, messages.body]) {
        assert.equal(sent.stream, true);
        assert.equal("tools" in sent, false, "the model is given no tools");
        assert.equal("tool_choice" in sent, false);
      }
      assert.equal(responses.body.store, false);
      assert.match(responses.body.instructions, /no tools/);
      assert.match(responses.body.input, /Repository files/);
      assert.match(responses.body.input, /src\/money\.js/);
      assert.equal(messages.body.messages.length, 1);
      assert.match(messages.body.system, /no tools/);
      assert.ok(messages.body.max_tokens > 0);
      assert.equal(messages.headers["anthropic-version"], "2023-06-01");
      assert.equal(responses.headers.authorization, `Bearer ${OPENAI_KEY}`, "the key goes in the auth header, to the connection's origin only");
    });

    await t.test("redaction: the key and the snapshot's secrets stay out of the prompt, the stored evidence, events and responses", async () => {
      const sent = JSON.stringify(openai.planning()[0].body);
      for (const value of [OPENAI_KEY, ANTHROPIC_KEY, STORED_SECRET, SHAPED_SECRET, "AKIAIOSFODNN7EXAMPLE"]) assert.equal(sent.includes(value), false, `the request carried ${value.slice(0, 10)}`);
      assert.match(sent, /\[secret\]/);
      const prompt = p.artifacts.get(alphaPlan.planningArtifacts!.prompt)!.toString("utf8");
      for (const value of [STORED_SECRET, SHAPED_SECRET, "AKIAIOSFODNN7EXAMPLE"]) assert.equal(prompt.includes(value), false, "the stored prompt is the one sent");
      const keys = [OPENAI_KEY, ANTHROPIC_KEY];
      for (const body of bodies) for (const key of keys) assert.equal(body.includes(key), false, "no response carries a key");
      for (const event of p.ledger.query()) for (const key of keys) assert.equal(JSON.stringify(event).includes(key), false, `${event.eventType} carries a key`);
      for (const file of filesUnder(dataDir)) for (const key of keys) assert.equal(file.text.includes(key), false, `${file.path} holds a key in clear`);
      const used = p.ledger.query().filter(e => e.eventType === "planning.route.used");
      assert.ok(used.some(e => (e.payload as any).ok && (e.payload as any).connectionId === openaiId && (e.payload as any).origin === "https://api.openai.com"));
    });

    await t.test("a non-streamed answer from a gateway is read the same way", async () => {
      assert.equal((await route("alpha", { kind: "api", connectionId: openaiId, model: "gpt-json" })).status, 200);
      const made = await plan("alpha", alphaRepo.id);
      assert.equal(made.packages.length, 2, decisions(made));
      assert.equal(made.plannerRoute?.reportedModel, "gpt-json-2026-11-01");
    });

    await t.test("errors: a rate limit and a mid-stream error leave the standard plan with the reason, and the key is scrubbed", async () => {
      assert.equal((await route("alpha", { kind: "api", connectionId: openaiId, model: "gpt-limit" })).status, 200);
      const limited = await plan("alpha", alphaRepo.id);
      assert.equal(limited.packages.length, 1);
      assert.match(decisions(limited), /Could not break this into steps: OpenAI is rate limiting this key/);
      assert.equal(decisions(limited).includes(OPENAI_KEY), false);
      assert.match(limited.plannerRoute?.fallbackReason ?? "", /HTTP 429/);
      assert.equal(limited.plannerRoute?.kind, "api");
      assert.equal(JSON.stringify(limited).includes(OPENAI_KEY), false);

      assert.equal((await route("beta", { kind: "api", connectionId: anthropicId, model: "claude-overloaded" })).status, 200);
      const overloaded = await plan("beta", betaRepo.id);
      assert.equal(overloaded.packages.length, 1);
      assert.match(decisions(overloaded), /the Messages API reported an error: Overloaded/);
    });

    await t.test("a model that stops answering times out with the reason", async () => {
      process.env.DEVSTUDIO_PLANNER_TIMEOUT_MS = "4000";
      try {
        assert.equal((await route("alpha", { kind: "api", connectionId: openaiId, model: "gpt-slow" })).status, 200);
        const started = Date.now();
        const slow = await plan("alpha", alphaRepo.id);
        assert.ok(Date.now() - started < 30_000);
        assert.equal(slow.packages.length, 1);
        assert.match(decisions(slow), /the model did not answer within 2 seconds/);
        assert.match(slow.plannerRoute?.fallbackReason ?? "", /did not answer/);
      } finally { delete process.env.DEVSTUDIO_PLANNER_TIMEOUT_MS; }
    });

    await t.test("a reply that plan validation rejects leaves the standard plan", async () => {
      assert.equal((await route("alpha", { kind: "api", connectionId: openaiId, model: "gpt-bad" })).status, 200);
      const bad = await plan("alpha", alphaRepo.id);
      assert.equal(bad.packages.length, 1);
      assert.match(decisions(bad), /the proposed plan was rejected: the proposal has no packages/);
      assert.equal(bad.plannerRoute?.kind, "api", "the plan still names the route its rejected reply came from");
    });

    await t.test("fallback: only a project that allows it falls back to the harness route, and the plan says why", async () => {
      const before = harness.calls.length;
      assert.equal((await route("alpha", { kind: "api", connectionId: openaiId, model: "gpt-limit", allowHarnessFallback: true })).status, 200);
      const fell = await plan("alpha", alphaRepo.id);
      assert.equal(harness.calls.length, before + 1, "the harness route was asked");
      assert.equal(fell.packages.length, 2);
      assert.equal(fell.plannerRoute?.kind, "harness");
      assert.equal(fell.plannerRoute?.harness, "fixture-harness");
      assert.equal(fell.plannerRoute?.connectionId, openaiId);
      assert.match(fell.plannerRoute?.fallbackReason ?? "", /rate limiting/);
      // beta does not allow it (the earlier overload case): the harness was never asked there
      assert.equal(harness.calls.filter(c => c.repository.id === betaRepo.id).length, 0);
    });

    await t.test("before any request: a model the probe did not list, and a revoked connection, fail with the reason", async () => {
      const requests = openai.planning().length + anthropic.planning().length;
      assert.equal((await route("alpha", { kind: "api", connectionId: openaiId, model: "gpt-unlisted" })).status, 200);
      const unlisted = await plan("alpha", alphaRepo.id);
      assert.match(decisions(unlisted), /last test did not list the model gpt-unlisted/);
      assert.match((await call("GET", "/api/projects/alpha/planner-route")).body.blocked, /did not list the model gpt-unlisted/);

      assert.equal((await route("beta", { kind: "api", connectionId: anthropicId, model: "claude-plan" })).status, 200);
      const connection = (await call("GET", "/api/model-connections")).body.connections.find((c: any) => c.id === anthropicId);
      assert.equal((await call("POST", `/api/model-connections/${anthropicId}/revoke`, { revision: connection.revision })).status, 200);
      const revoked = await plan("beta", betaRepo.id);
      assert.equal(revoked.packages.length, 1);
      assert.match(decisions(revoked), /Anthropic planning was revoked/);
      assert.equal(openai.planning().length + anthropic.planning().length, requests, "no planning request was sent");
      assert.equal((await route("beta", { kind: "api", connectionId: anthropicId, model: "claude-plan" })).status, 400, "a revoked connection cannot be chosen again");
    });

    // review fix: a task can choose its own route, over its project's (the brief's order starts at the task)
    await t.test("a task's own planning route wins over its project's, and is refused once the task is planned", async () => {
      assert.equal((await route("alpha", { kind: "api", connectionId: openaiId, model: "gpt-plan" })).status, 200);
      const created = await call("POST", "/api/initiatives", { title: "Rounding", objective: "Add a rounding helper.", repositoryIds: [alphaRepo.id], workflow: "feature", projectId: "alpha" });
      const id = created.body.id as string;
      assert.equal((await call("POST", `/api/initiatives/${id}/planner-route`, { route: { kind: "api", connectionId: "mc-none", model: "x" } })).status, 400);
      const chosen = await call("POST", `/api/initiatives/${id}/planner-route`, { route: { kind: "harness" } });
      assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
      assert.equal(chosen.body.source, "task");
      const requests = openai.planning().length, before = harness.calls.length;
      const planned = await call("POST", `/api/initiatives/${id}/plan`, {});
      assert.equal(planned.status, 200, JSON.stringify(planned.body));
      assert.deepEqual([planned.body.plannerRoute?.kind, planned.body.plannerRoute?.source], ["harness", "task"]);
      assert.equal(openai.planning().length, requests, "the project's API route was not used");
      assert.equal(harness.calls.length, before + 1);
      assert.equal((await call("POST", `/api/initiatives/${id}/planner-route`, { route: null })).status, 409, "too late once it is broken into steps");
    });

    await t.test("DEVSTUDIO_PLANNER_HARNESS stays an operator override over a project's API route", async () => {
      assert.equal((await route("alpha", { kind: "api", connectionId: openaiId, model: "gpt-plan" })).status, 200);
      const requests = openai.planning().length, before = harness.calls.length;
      process.env.DEVSTUDIO_PLANNER_HARNESS = "pi";
      try {
        const pinned = await plan("alpha", alphaRepo.id);
        assert.equal(harness.calls.length, before + 1);
        assert.equal(openai.planning().length, requests);
        assert.equal(pinned.plannerRoute?.source, "operator");
        assert.equal((await call("GET", "/api/projects/alpha/planner-route")).body.source, "operator");
      } finally { delete process.env.DEVSTUDIO_PLANNER_HARNESS; }
    });

    await t.test("Test planning sends Studio's sample request, never project data, and reports what came back", async () => {
      const before = openai.planning().length;
      const tested = await call("POST", `/api/model-connections/${openaiId}/test-planning`, { model: "gpt-bad" });
      assert.equal(tested.status, 200, JSON.stringify(tested.body));
      assert.equal(tested.body.ok, false);
      assert.match(tested.body.detail, /plan validation refused the reply/);
      assert.equal(openai.planning().length, before + 1);
      const sent = openai.planning().at(-1)!.body.input as string;
      assert.match(sent, /Add a retry helper, a rate limiter and request logging/, "the built-in sample request");
      for (const project of ["alpha-app", "src/money.js", "rounding"]) assert.equal(sent.toLowerCase().includes(project.toLowerCase()), false, `project data (${project}) was sent`);
      const unlisted = await call("POST", `/api/model-connections/${openaiId}/test-planning`, { model: "gpt-unlisted" });
      assert.equal(unlisted.body.ok, false);
      assert.equal(unlisted.body.sent, false);
      assert.equal(openai.planning().length, before + 1, "nothing was sent for a model the probe did not list");
      assert.ok(p.ledger.query().some(e => e.eventType === "planning.route.tested"));
    });
  });

test("API proposers read a stream directly and normalize failures without the key", async t => {
  const answer = "{\"packages\":[]}";
  const stream = (events: string) => new Response(events, { headers: { "content-type": "text/event-stream" } });
  const responses = new ResponsesPlanProposer({ provider: "openai", origin: "https://api.openai.com", model: "m", key: OPENAI_KEY,
    fetcher: (async () => stream(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: answer })}\r\n\r\ndata: ${JSON.stringify({ type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } })}\r\n\r\n`)) as typeof fetch });
  await assert.rejects(responses.propose({ prompt: "p", timeoutMs: 5000 }), /cut off \(max_output_tokens\)/);
  const ended = new MessagesPlanProposer({ provider: "anthropic", origin: "https://api.anthropic.com", model: "m", key: ANTHROPIC_KEY,
    fetcher: (async () => stream(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: answer } })}\n\n`)) as typeof fetch });
  await assert.rejects(ended.propose({ prompt: "p", timeoutMs: 5000 }), /stream ended before the answer was complete/);
  const echoed = new MessagesPlanProposer({ provider: "anthropic", origin: "https://api.anthropic.com", model: "m", key: ANTHROPIC_KEY,
    fetcher: (async () => { throw new Error(`socket hang up while sending ${ANTHROPIC_KEY}`); }) as typeof fetch });
  await assert.rejects(echoed.propose({ prompt: "p", timeoutMs: 5000 }), (e: Error) => !e.message.includes(ANTHROPIC_KEY) && /could not reach api\.anthropic\.com/.test(e.message));
  const deltas: string[] = [];
  const ok = new MessagesPlanProposer({ provider: "anthropic", origin: "https://api.anthropic.com", model: "m", key: ANTHROPIC_KEY, onDelta: d => deltas.push(d),
    fetcher: (async (_url: string, init: RequestInit) => {
      assert.equal(String(init.body).includes(ANTHROPIC_KEY), false, "the key is never in a request body");
      return stream([{ type: "content_block_delta", delta: { type: "text_delta", text: "{\"packages\":" } }, { type: "content_block_delta", delta: { type: "text_delta", text: "[]}" } },
        { type: "message_stop" }].map(e => `data: ${JSON.stringify(e)}\n\n`).join(""));
    }) as unknown as typeof fetch });
  const proposal = await ok.propose({ prompt: `my key is ${ANTHROPIC_KEY}`, timeoutMs: 5000 });
  assert.equal(proposal.raw, answer);
  assert.deepEqual(deltas, ["{\"packages\":", "[]}"], "each streamed piece arrives as it comes");
  assert.equal(redactPlanningText("password=hunter2024 and the token: expiry"), "password=[secret] and the token: expiry", "prose stays, values go");
  void t;
});
