import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import type { ExecutionAttempt, ExecutionEvidence } from "../packages/contracts/index.ts";

test("the Studio fixture builds a preview in verification and serves the resulting artifact", async t => {
  const studio = await createPlatform({ dataDir: DATA });
  const api = Fastify();
  t.after(() => api.close());
  await registerRoutes(api, studio);
  const created = await api.inject({ method: "POST", url: "/api/demo/preview", payload: {} });
  assert.equal(created.statusCode, 200, created.body);
  const id = created.json<ExecutionAttempt>().executionId;
  const execution = studio.store.state.executions[id];
  const url = "/api/executions/" + id + "/preview";
  await waitFor(() => ["Failed", "Succeeded"].includes(execution.state), 20_000, 20);
  assert.equal(execution.state, "Succeeded", execution.error);
  const response = await api.inject({ method: "GET", url });
  assert.equal(response.statusCode, 200, response.body);
  assert.match(String(response.headers["content-type"]), /application\/json/);
  const { document } = response.json<{ document: string }>();
  assert.match(document, /<h1>Requirements overview<\/h1>/);
  assert.match(document, /<style>/);
  assert.match(document, /default-src 'none'/);
  assert.match(document, /form-action 'none'/);
  const evidence = studio.artifacts.getJson<ExecutionEvidence>(execution.evidenceRef!);
  assert.equal(evidence?.preview?.path, "dist/index.html");
  assert.equal(evidence?.preview?.artifact?.mediaType, "text/html");
  assert.equal(studio.artifacts.get(evidence!.preview!.artifact!.uri)?.toString("utf8"), document);

  const [repo] = await studio.bootstrapFixtures(["empty-repo"]);
  const initiative = await studio.createInitiative("Preview isolation", "Preview a static sample", [repo.id], "bootstrap", {
    test: "test -f index.html", preview: { path: "index.html" },
  });
  const plan = await studio.planInitiative(initiative.id);
  const [wp] = plan.packages;
  wp.spec.execution.fixture = { stepDelayMs: 5, edits: [{ path: "index.html", content:
    '<meta http-equiv="refresh" content="0;url=https://example.test/"><h1>Static preview</h1>' +
    '<script>console.log("script fixture marker")</script><a href="https://example.test/">Sample link</a>' +
    '<form action="https://example.test/"><input name="sample"></form><iframe src="https://example.test/"></iframe>',
  }] };
  studio.approvePlan(plan.id);
  const screened = await studio.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture", runnerId: studio.local.runnerId });
  await waitFor(() => ["Failed", "Succeeded"].includes(screened.state), 20_000, 20);
  assert.equal(screened.state, "Succeeded", screened.error);
  const preview = await api.inject({ method: "GET", url: "/api/executions/" + screened.executionId + "/preview" });
  assert.equal(preview.statusCode, 200, preview.body);
  const html = preview.json<{ document: string }>().document;
  assert.match(html, /Static preview/);
  assert.doesNotMatch(html, /<script|<iframe|<form|https:\/\/example\.test|script fixture marker|http-equiv="refresh"/);

  const missing = await api.inject({ method: "GET", url: "/api/executions/unknown/preview" });
  assert.equal(missing.statusCode, 404);
});
