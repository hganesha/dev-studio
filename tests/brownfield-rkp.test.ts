import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import Fastify from "fastify";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { checkedGit } from "../packages/common/fsutil.ts";
import type { ExecutionPlan, RepositoryKnowledge, RkpModelOptions, RkpScannerCatalog, RkpScannerFinding, RkpScannerRun, RkpSummary } from "../packages/contracts/index.ts";
import { RkpCompiler } from "../packages/repository-intelligence/rkp.ts";

const token = (role: string) => "disposable_rkp_control_plane_" + role;
const sourceBody = 'from fastapi import FastAPI\napp = FastAPI()\n@app.get("/fixtures")\ndef fixtures():\n    return {"ready": True}\n';

test("brownfield RKP pins the Git commit, applies selected models, and hydrates verified knowledge", { timeout: 180_000 }, async t => {
  const safeEnv = { PATH: process.env.PATH, HOME: process.env.HOME, DEVSTUDIO_RKP_ENGINE: process.env.DEVSTUDIO_RKP_ENGINE,
    DEVSTUDIO_RKP_PYTHON: process.env.DEVSTUDIO_RKP_PYTHON };
  if (!(await new RkpCompiler(DATA, new ArtifactStore(DATA), safeEnv).models()).available) {
    t.skip("gh-model Python environment is required for RKP integration tests");
    return;
  }
  const seen: string[] = [];
  const mock = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    seen.push(req.url + " " + body.model);
    if (/DIRTY_ONLY_MARKER|UNTRACKED_ONLY_MARKER/.test(raw)) return res.writeHead(400).end();
    res.setHeader("content-type", "application/json");
    if (req.url === "/providers/microsoft/v1/systemone") {
      const options = Object.keys(body.questions.decision.criteria);
      const choice = options.includes("library") ? "library" : options[0];
      return res.end(JSON.stringify({ model: body.model, answers: { decision: { type: "choice", choice,
        probabilities: Object.fromEntries(options.map(value => [value, value === choice ? 0.99 : 0.01 / options.length])) } } }));
    }
    if (req.url === "/openai/v1/chat/completions") {
      const data = JSON.parse(body.messages[1].content).data;
      return res.end(JSON.stringify({ model: body.model, choices: [{ message: { content: JSON.stringify({
        hypotheses: [{ statement: "The service exposes the fixtures endpoint.", evidence_ids: [data.evidence_ids[0]] }],
      }) } }] }));
    }
    res.writeHead(404).end();
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  t.after(() => { mock.closeAllConnections(); mock.close(); });
  const address = "http://127.0.0.1:" + (mock.address() as AddressInfo).port;
  const platform = await createPlatform({ dataDir: DATA, rkpEnvironment: { ...safeEnv,
    RKP_ALLOW_PROVIDERS: "microsoft-decision,azure-openai",
    RKP_MSDECISION_ENDPOINT: address, RKP_MSDECISION_DEPLOYMENT: "mock-decision-v1", RKP_MSDECISION_API_KEY: "synthetic-local-only",
    RKP_AZURE_OPENAI_ENDPOINT: address, RKP_LLM_DEPLOYMENT: "mock-llm-v1", RKP_AZURE_OPENAI_API_KEY: "synthetic-local-only",
  } });
  const app = Fastify();
  installAccess(app, parseCredentials(["operator", "approver", "viewer"].map(role => ({ role, id: role, token: token(role) }))));
  await registerRoutes(app, platform);
  t.after(() => app.close());
  const request = (role: string, url: string, payload?: object) => app.inject({
    method: payload ? "POST" : "GET", url, payload, headers: { authorization: "Bearer " + token(role) },
  });
  const source = join(DATA, "fixture");
  mkdirSync(join(source, "api"), { recursive: true });
  mkdirSync(join(source, "tooling"), { recursive: true });
  await checkedGit(source, "init", "-q", "-b", "main");
  writeFileSync(join(source, "api", "pyproject.toml"), '[project]\nname = "fixture-api"\nversion = "0.1.0"\ndependencies = ["fastapi"]\n');
  writeFileSync(join(source, "api", "main.py"), sourceBody);
  writeFileSync(join(source, "api", "Dockerfile"), 'FROM python:3.12-slim\nWORKDIR /app\nCMD ["python", "main.py"]\n');
  writeFileSync(join(source, "api", "openapi.yaml"), "openapi: 3.0.3\ninfo:\n  title: Fixture API\n  version: '1'\npaths:\n  /fixtures:\n    get:\n      responses:\n        '200':\n          description: OK\n");
  writeFileSync(join(source, "tooling", "package.json"), '{"name":"ambiguous-tools","version":"1.0.0"}');
  writeFileSync(join(source, "tooling", "index.js"), "export function answer() { return 42; }\n");
  await checkedGit(source, "add", ".");
  await checkedGit(source, "-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture");
  const baseline = await checkedGit(source, "rev-parse", "HEAD");
  writeFileSync(join(source, "api", "main.py"), sourceBody + "# DIRTY_ONLY_MARKER\n");
  writeFileSync(join(source, "private.txt"), "UNTRACKED_ONLY_MARKER");
  const status = await checkedGit(source, "status", "--porcelain");
  const repository = await platform.registerRepository(source);
  const root = "/api/repositories/" + repository.id + "/rkp";
  const catalog = (await request("approver", "/api/rkp/models")).json<RkpModelOptions>();
  assert.deepEqual(catalog.decisionModels, [{ id: "microsoft-decision", model: "microsoft-decision/mock-decision-v1" }]);
  assert.equal(catalog.llmModel, "azure-openai/mock-llm-v1");
  const scannerResponse = await request("viewer", "/api/registry/scanners");
  assert.equal(scannerResponse.statusCode, 200, scannerResponse.body);
  const scannerCatalog = scannerResponse.json<RkpScannerCatalog>();
  assert.equal(scannerCatalog.available, true);
  assert.equal(new Set(scannerCatalog.scanners.map(scanner => scanner.id)).size, scannerCatalog.scanners.length);
  assert.ok(scannerCatalog.scanners.some(scanner => scanner.id === "typescript.source" && scanner.family === "typescript" && scanner.version));
  assert.ok(scannerCatalog.scanners.some(scanner => scanner.family === "web" && scanner.platformPack));
  assert.equal(seen.length, 0);
  const rules = await request("operator", root, {});
  assert.equal(rules.statusCode, 200, rules.body);
  const offline = rules.json<RepositoryKnowledge>();
  assert.equal(offline.commitSha, baseline);
  assert.equal(seen.length, 0);
  const metadata = (await request("viewer", root + "/" + offline.id)).json<{ summary: RkpSummary }>().summary;
  assert.ok(metadata.components.some(component => component.name === "fixture-api" && component.kind === "service" && component.evidenceIds.length));
  assert.ok(metadata.components.some(component => component.name === "ambiguous-tools" && component.status === "unknown"));
  assert.ok(metadata.kinds.Endpoint > 0);
  assert.ok(metadata.coverage.inventory.denominator > 0);
  assert.ok(metadata.groups?.contracts.items.some(item => item.name.includes("/fixtures") && item.citations[0]?.path.startsWith("api/")));
  assert.ok(metadata.groups?.deployment.items.some(item => item.citations.some(citation => citation.path === "api/Dockerfile")));

  const input = { title: "Review fixture classification", objective: "Review the API", repositoryIds: [repository.id], workflow: "review",
    rkp: { decisionModel: "microsoft-decision", llm: "behavior" } };
  assert.equal((await request("operator", "/api/initiatives", input)).statusCode, 403);
  assert.equal((await request("operator", root, input.rkp)).statusCode, 403);
  assert.equal((await request("approver", root, { decisionModel: "jev" })).statusCode, 400);
  const created = await request("approver", "/api/initiatives", input);
  assert.equal(created.statusCode, 200, created.body);
  const planned = await request("approver", "/api/initiatives/" + created.json().id + "/plan", {});
  assert.equal(planned.statusCode, 200, planned.body);
  const plan = planned.json<ExecutionPlan>();
  const knowledge = plan.packages[0].spec.repositoryKnowledge!;
  assert.equal(knowledge.commitSha, baseline);
  assert.equal(plan.packages[0].spec.repositories[0].baseline, baseline);
  assert.ok(seen.includes("/providers/microsoft/v1/systemone mock-decision-v1"));
  assert.ok(seen.includes("/openai/v1/chat/completions mock-llm-v1"));
  const result = (await request("viewer", root + "/" + knowledge.id)).json<{ analysis: RepositoryKnowledge; summary: RkpSummary }>();
  assert.deepEqual(result.summary.models, { decision: "microsoft-decision/mock-decision-v1", llm: "azure-openai/mock-llm-v1" });
  assert.ok(result.summary.decisions.decision_model);
  assert.ok(result.summary.decisions.llm);
  assert.notEqual(knowledge.rkpHash, offline.rkpHash);
  const bundle = join(DATA, "rkp", knowledge.id, ".rkp", "knowledge");
  assert.equal(JSON.parse(readFileSync(join(bundle, "manifest.json"), "utf8")).commit_sha, baseline);
  assert.match(readFileSync(join(bundle, "decisions.jsonl"), "utf8"), /untrusted_generated/);
  assert.ok(!existsSync(join(source, ".rkp")));
  assert.equal(await checkedGit(source, "status", "--porcelain"), status);

  const work = platform.store.state.plans[plan.id].packages[0];
  work.spec.execution.fixture = { report: { reviewedPaths: ["api/main.py"], findings: [] } };
  platform.approvePlan(plan.id);
  const execution = await platform.engine.dispatch(plan.id, work.metadata.id, { harness: "fixture", runnerId: platform.local.runnerId });
  await waitFor(() => execution.state === "Succeeded" || execution.state === "Failed", 90_000, 30);
  assert.equal(execution.state, "Succeeded", execution.error);
  const privatePath = join(DATA, "workspaces", execution.workspaceId!, ".devstudio");
  const context = JSON.parse(readFileSync(join(privatePath, "context.json"), "utf8"));
  assert.equal(context.repositoryKnowledge.rkpHash, knowledge.rkpHash);
  assert.deepEqual(JSON.parse(readFileSync(join(privatePath, "repository-knowledge.json"), "utf8")), result.summary);
});

test("rules-only RKP publishes Fastify routes, schema contracts and worker job evidence", { timeout: 90_000 }, async t => {
  const safeEnv = { PATH: process.env.PATH, HOME: process.env.HOME, DEVSTUDIO_RKP_ENGINE: process.env.DEVSTUDIO_RKP_ENGINE,
    DEVSTUDIO_RKP_PYTHON: process.env.DEVSTUDIO_RKP_PYTHON };
  if (!(await new RkpCompiler(DATA, new ArtifactStore(DATA), safeEnv).models()).available) {
    t.skip("gh-model Python environment is required for RKP integration tests");
    return;
  }
  const platform = await createPlatform({ dataDir: DATA, rkpEnvironment: safeEnv });
  const app = Fastify();
  await registerRoutes(app, platform);
  t.after(() => app.close());
  const root = join(DATA, "fastify-worker");
  for (const name of ["api", "worker", "contracts"]) mkdirSync(join(root, name), { recursive: true });
  await checkedGit(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "package.json"), '{"name":"fixture","private":true,"workspaces":["api","worker","contracts"]}');
  writeFileSync(join(root, "api/package.json"), '{"name":"fixture-fastify","dependencies":{"fastify":"^5.0.0"}}');
  writeFileSync(join(root, "api/server.ts"), "import Fastify from 'fastify';\nconst api = Fastify();\napi.get('/assets/:id', readAsset);\n");
  writeFileSync(join(root, "worker/package.json"), '{"name":"fixture-worker","dependencies":{"react":"^19.0.0"}}');
  writeFileSync(join(root, "worker/process.ts"), "import {runOneJob as run} from './jobs.js';\nwhile (!stopping) { await run(store, worker, handlers); }\n");
  writeFileSync(join(root, "worker/jobs.ts"), "export function runOneJob(store, worker, handlers) { return store.claimJob(worker, handlers); }\n");
  writeFileSync(join(root, "contracts/package.json"), '{"name":"fixture-contracts","main":"index.ts","dependencies":{"zod":"^4.0.0"}}');
  writeFileSync(join(root, "contracts/index.ts"), "import {z} from 'zod';\nexport const JobKindSchema = z.enum(['asset.copy']);\n");
  writeFileSync(join(root, "contracts/assets.json"), '{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object"}');
  writeFileSync(join(root, "contracts/config.json"), '{"$schema":"https://example.test/config","title":"Unrelated"}');
  await checkedGit(root, "add", ".");
  await checkedGit(root, "-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture");
  const repository = await platform.registerRepository(root);
  const url = "/api/repositories/" + repository.id + "/rkp";
  const scan = await app.inject({ method: "POST", url, payload: {} });
  assert.equal(scan.statusCode, 200, scan.body);
  const report = await app.inject({ method: "GET", url: url + "/" + scan.json<RepositoryKnowledge>().id });
  assert.equal(report.statusCode, 200, report.body);
  const { summary } = report.json<{ summary: RkpSummary }>();
  assert.deepEqual(summary.groups?.contracts.items.map(item => [item.kind, item.name, item.citations[0]?.path]), [
    ["Interface", "assets.json", "contracts/assets.json"], ["Endpoint", "GET /assets/:id", "api/server.ts"],
  ]);
  assert.deepEqual(summary.groups?.jobs.items.map(item => [item.name, item.citations[0]?.path]), [["asset.copy", "contracts/index.ts"]]);
  const apiComponent = summary.components.find(component => component.name === "fixture-fastify");
  assert.equal(apiComponent?.kind, "service");
  const worker = summary.components.find(component => component.name === "fixture-worker");
  assert.equal(worker?.kind, "worker");
  assert.equal(worker?.status, "supported");
  assert.deepEqual(worker.citations?.[0], { path: "worker/process.ts", line: 2 });
  const scanRun = scan.json<RepositoryKnowledge>();
  assert.ok(scanRun.scannersRef);
  const scannerUrl = url + "/" + scanRun.id + "/scanners";
  const trace = await app.inject({ method: "GET", url: scannerUrl });
  assert.equal(trace.statusCode, 200, trace.body);
  const { scanners } = trace.json<{ scanners: RkpScannerRun[] }>();
  const typescript = scanners.find(scanner => scanner.id === "typescript.source");
  assert.equal(typescript?.files, 4);
  assert.equal(typescript?.kinds.Endpoint, 1);
  assert.equal(typescript?.kinds.Job, 1);
  assert.ok(!scanners.some(scanner => scanner.id === "contract.protobuf"));
  const scanEvidence = await app.inject({ method: "GET", url: scannerUrl + "/typescript.source?kind=Endpoint" });
  assert.equal(scanEvidence.statusCode, 200, scanEvidence.body);
  const { findings } = scanEvidence.json<{ findings: RkpScannerFinding[] }>();
  assert.equal(findings.length, 1);
  assert.deepEqual([findings[0].label, findings[0].path, findings[0].line], ["GET /assets/:id", "api/server.ts", 3]);
  assert.match(findings[0].excerpt, /api\.get\('\/assets\/:id'/);
  assert.ok(findings[0].evidenceId);
  const schema = scanners.find(scanner => scanner.id === "contract.json-schema");
  assert.ok(schema && schema.files > schema.observations);
  assert.equal(schema.kinds.Interface, 1);
  assert.equal((await app.inject({ method: "GET", url: scannerUrl + "/contract.protobuf" })).statusCode, 404);
  const citation = { scannerId: "typescript.source", ...findings[0], label: "Asset content route" };
  const filtered = await app.inject({ method: "GET", url: scannerUrl + "/typescript.source?" +
    new URLSearchParams({ evidence: citation.evidenceId, path: citation.path }) });
  assert.deepEqual(filtered.json().findings, findings);
  const initiative = await platform.createInitiative("Review scanner evidence", "Check asset contracts", [repository.id], "review");
  const original = await platform.planInitiative(initiative.id);
  const planUrl = "/api/initiatives/" + initiative.id + "/plan";
  const evidenceRevision = { basePlanId: original.id, knowledgeId: scanRun.id, summary: "Review pinned asset evidence.",
    steps: [{ title: "Check asset contract", action: "Review the route.", acceptance: "Route evidence exists.", evidence: [citation] }] };
  const revise = (revision: typeof evidenceRevision) => app.inject({ method: "POST", url: planUrl, payload: { evidenceRevision: revision } });
  const bad = structuredClone(evidenceRevision);
  bad.steps[0].evidence[0].line++;
  assert.equal((await revise(bad)).statusCode, 400);
  assert.equal(platform.store.state.initiatives[initiative.id].planId, original.id);
  const response = await revise(evidenceRevision);
  assert.equal(response.statusCode, 200, response.body);
  const revised = response.json<ExecutionPlan>();
  assert.equal(revised.revision, original.revision + 1);
  assert.equal(revised.approved, false);
  assert.equal(revised.packages[0].spec.repositoryKnowledge?.id, scanRun.id);
  assert.equal(revised.solutionDesign.scannerEvidence?.steps[0].evidence[0].evidenceId, citation.evidenceId);
  assert.equal(platform.store.state.initiatives[initiative.id].planId, revised.id);
  assert.equal((await revise(evidenceRevision)).statusCode, 400);
  assert.equal(Object.values(platform.store.state.executions).some(run => run.planId === revised.id), false);
  const { scannersRef: _scannersRef, ...historical } = scanRun;
  platform.store.mutate(state => { state.repositoryKnowledge[scanRun.id] = historical; });
  assert.equal((await app.inject({ method: "GET", url: scannerUrl })).json().scanners, null);
  assert.equal((await app.inject({ method: "GET", url: scannerUrl + "/typescript.source" })).statusCode, 404);
});
