#!/usr/bin/env -S npx tsx
/**
 * devstudio CLI — thin client over the control-plane API (§36). Every action the Studio UI can take
 * is available here so automation and CI can drive the same workflows.
 *   npm run cli -- <command> [args]     (DEVSTUDIO_API defaults to http://localhost:8080/api)
 */
import { readFileSync } from "node:fs";
import { bearer, login, logout } from "./cli-sign-in.ts";
import { lineDiff } from "../../../packages/prompts/diff.ts";

process.stdout.on("error", (e: any) => { if (e.code === "EPIPE") process.exit(0); throw e; });
const API = process.env.DEVSTUDIO_API ?? "http://localhost:8080/api";
const [cmd, ...args] = process.argv.slice(2);
const flags: Record<string, string> = {};
const pos: string[] = [];
for (let i = 0; i < args.length; i++) { const a = args[i]; if (a.startsWith("--")) { const [k, v] = a.slice(2).split(/=(.*)/s, 2); flags[k] = v ?? (args[i + 1] && !args[i + 1].startsWith("--") ? args[++i] : "true"); } else pos.push(a); }

async function call(method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = body ? { "content-type": "application/json" } : {};
  const token = bearer(API);
  if (token) headers.authorization = "Bearer " + token;
  const r = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json: any; try { json = JSON.parse(text); } catch { json = text; }
  if (!r.ok) { console.error(`✖ ${method} ${path} → ${r.status}`, typeof json === "string" ? json : json.error ?? json); process.exit(1); }
  return json;
}
const out = (x: unknown) => console.log(flags.json ? JSON.stringify(x, null, 2) : typeof x === "string" ? x : JSON.stringify(x, null, 2));
const table = (rows: Record<string, unknown>[]) => { if (flags.json) return out(rows); console.table(rows); };
const list = (s?: string) => (s ? s.split(",").map((x) => x.trim()).filter(Boolean) : undefined);

const commands: Record<string, [string, () => Promise<void>]> = {
  login: ["Sign in through the hosted Studio identity provider", () => login(API)],
  logout: ["Revoke the saved Studio session for this controller", () => logout(API)],
  startup: ["Show controller readiness, instance and backend capabilities", async () => out(await call("GET", "/startup"))],
  "github-account": ["github-account [LOGIN | --token] — show or choose the local publication identity", async () =>
    out(pos[0] || flags.token ? await call("PUT", "/settings/personal-github", { account: flags.token ? null : pos[0] }) : await call("GET", "/settings/personal-github"))],
  overview: ["Platform overview", async () => out(await call("GET", "/overview"))],
  bootstrap: ["Register the sample repositories used for checks", async () => table((await call("POST", "/demo/bootstrap", {})).map((r: any) => ({ id: r.id, name: r.name, kind: r.kind })))],
  repos: ["List repositories", async () => table((await call("GET", "/repositories")).map((r: any) => ({ id: r.id, name: r.name, kind: r.kind, path: r.path })))],
  register: ["register <path> [--name n] [--readOnly] [--restricted]", async () => out(await call("POST", "/repositories/register", { path: pos[0], name: flags.name, readOnly: !!flags.readOnly, restricted: !!flags.restricted }))],
  inspect: ["inspect <repoId> — scan dependencies, strategy, conflicts", async () => {
    const p = await call("POST", `/repositories/${pos[0]}/inspect`, {});
    if (flags.json) return out(p);
    console.log(`ecosystems: ${p.ecosystems?.join(", ")}  modules: ${p.modules?.length ?? 0}  strategy: ${p.strategy?.workspace} (${p.strategy?.scenarios?.join(", ")})`);
    table(p.facts.map((f: any) => ({ capability: f.capability, constraint: f.constraint ?? "", class: f.classification, source: `${f.source.path ?? f.source.kind}${f.source.line ? ":" + f.source.line : ""}` })));
    for (const c of p.conflicts ?? []) console.log(`⚠ conflict ${c.capability}: ${c.facts.map((f: any) => `${f.constraint}@${f.path}`).join(" vs ")}`);
  }],
  snapshot: ["snapshot <repoId>", async () => out(await call("POST", `/repositories/${pos[0]}/snapshot`, {}))],
  compile: ["compile <repoId> [--harness codex] [--wp WP-01 --plan P] [--capabilities a,b] [--isolation standard|dedicated] — compile without provisioning", async () => {
    const r = await call("POST", "/environments/compile", { repositoryId: pos[0], harness: flags.harness ?? "codex", planId: flags.plan, workPackageId: flags.wp, capabilities: list(flags.capabilities), skills: list(flags.skills), isolation: flags.isolation, network: flags.network, approvals: list(flags.approve) });
    if (flags.json) return out(r);
    console.log(`status: ${r.status}  digest: ${r.lock?.environmentDigest ?? "-"}`);
    table(r.graph.nodes.map((n: any) => ({ component: n.componentId, version: n.resolvedVersion, category: n.category, via: n.reasons?.[0]?.source?.kind })));
    if (r.physicalPlan) console.log(`runtime: ${r.physicalPlan.runtime} on ${r.physicalPlan.runnerId ?? "—"}  (${r.logicalPlan?.resources?.cpu} vCPU / ${r.logicalPlan?.resources?.memoryGB} GB)`);
    for (const c of r.graph.conflicts ?? []) console.log(`⚠ ${c.kind}: ${c.message ?? c.capability}`);
    for (const a of r.graph.pendingApprovals ?? []) console.log(`⏸ approval required: ${a.capability} (${a.reason ?? a.classification})`);
  }],
  initiative: ["initiative <title> --repos id1,id2 [--workflow name] [--decompose] [--checks-file verification.json] [--test command] [--preview-path path --preview-build command] [--probe command --expected-failure text]", async () => out(await call("POST", "/initiatives", {
    title: pos[0], objective: flags.objective ?? pos[0], repositoryIds: list(flags.repos) ?? [], workflow: flags.workflow, decompose: flags.decompose && flags.decompose !== "false" ? true : undefined,
    checks: flags["checks-file"] ? JSON.parse(readFileSync(flags["checks-file"], "utf8")) :
      { test: flags.test, probe: flags.probe, expectedFailure: flags["expected-failure"], testFiles: list(flags["test-files"]),
        preview: flags["preview-path"] ? { path: flags["preview-path"], build: flags["preview-build"] } : undefined },
  }))],
  plan: ["plan <initiativeId> — Pi decomposition into work packages", async () => {
    const p = await call("POST", `/initiatives/${pos[0]}/plan`, {});
    if (flags.json) return out(p);
    console.log(`plan ${p.id} (planner: ${p.planner})`);
    table(p.packages.map((w: any) => ({ id: w.metadata.id, title: w.spec.title, harness: w.spec.execution.preferredHarness, writable: w.spec.scope.writable.join(" "), deps: w.spec.dependencies.map((d: any) => `${d.package}:${d.condition}`).join(" ") })));
  }],
  show: ["show <planId> — states, readiness, executions", async () => {
    const p = await call("GET", `/plans/${pos[0]}`);
    if (flags.json) return out(p);
    console.log(`layers: ${JSON.stringify(p.layers)}  approved: ${p.approved}`);
    table(p.packages.map((w: any) => { const id = w.metadata.id; const r = p.readiness?.find((x: any) => x.packageId === id); return { id, state: p.states?.[id]?.state ?? "Planned", ready: r?.ready, blockers: (r?.reasons ?? []).join("; ").slice(0, 80) }; }));
    table((p.executions ?? []).map((e: any) => ({ execution: e.executionId, wp: e.workPackageId, attempt: e.attempt, harness: e.harness, state: e.state, error: (e.error ?? "").slice(0, 60) })));
  }],
  approve: ["approve <planId> [--runner id] [--runtime kind] [--harness h] [--network profile]", async () => out(await call("POST", `/plans/${pos[0]}/approve`, { executionTarget: { runnerId: flags.runner, runtime: flags.runtime, harness: flags.harness, network: flags.network } }))],
  "approve-contract": ["approve-contract <planId> <contractPath>", async () => out(await call("POST", `/plans/${pos[0]}/contracts/approve`, { contract: pos[1] }))],
  run: ["run <planId> [--network profile] [--runner id]", async () => table(await call("POST", `/plans/${pos[0]}/dispatch-ready`, { network: flags.network, runnerId: flags.runner }))],
  dispatch: ["dispatch <wpId> --plan P [--harness h] [--runner id] [--network profile] [--approve cap1,cap2]", async () => out(await call("POST", `/packages/${pos[0]}/dispatch`, { planId: flags.plan, harness: flags.harness, approvals: list(flags.approve), network: flags.network, runnerId: flags.runner }))],
  executions: ["List executions", async () => table((await call("GET", "/executions")).map((e: any) => ({ id: e.executionId, wp: e.workPackageId, attempt: e.attempt, harness: e.harness, state: e.state })))],
  execution: ["execution <id>", async () => out(await call("GET", `/executions/${pos[0]}`))],
  steer: ["steer <executionId> <message>", async () => out(await call("POST", `/executions/${pos[0]}/steer`, { instruction: pos.slice(1).join(" ") }))],
  reply: ["reply <executionId> <requestId> '<answers JSON>'", async () =>
    out(await call("POST", `/executions/${pos[0]}/interactions/${pos[1]}/reply`, { answers: JSON.parse(pos[2]) }))],
  "tool-approval": ["tool-approval <executionId> <requestId> <approve|deny>", async () =>
    out(await call("POST", `/executions/${pos[0]}/interactions/${pos[1]}/approval`, { decision: pos[2] }))],
  cancel: ["cancel <executionId>", async () => out(await call("POST", `/executions/${pos[0]}/cancel`, {}))],
  resume: ["resume <executionId> [--harness h]", async () => out(await call("POST", `/executions/${pos[0]}/resume`, { harness: flags.harness }))],
  expand: ["expand <environmentId> <capability> [--reason r] [--approve]", async () => out(await call("POST", `/environments/${pos[0]}/expand`, { capability: pos[1], reason: flags.reason, approved: !!flags.approve }))],
  integrate: ["integrate <initiativeId> [--plan planId] [--strategy local-commit|patch-bundle|pull-request]", async () => out(await call("POST", "/integration/enqueue", { initiativeId: pos[0], planId: flags.plan, strategy: flags.strategy }))],
  batches: ["List integration batches", async () => { for (const b of await call("GET", "/integration/batches")) { console.log(`${b.id} ${b.state}`); for (const s of b.steps) console.log(`  ${s.ok ? "✔" : "✖"} ${s.step.padEnd(10)} ${s.detail}`); } }],
  deliveries: ["List deliveries", async () => table(await call("GET", "/deliveries"))],
  publish: ["publish <batchId>", async () => out(await call("POST", `/delivery/${pos[0]}/publish`, {}))],
  runners: ["Runner inventory", async () => table((await call("GET", "/runners")).runners.map((r: any) => ({ id: r.runnerId, pool: r.poolId, runtimes: r.runtimes.join(","), status: r.status, platform: `${r.platform.os}-${r.platform.architecture}`, cpu: `${r.reserved?.cpu ?? 0}/${r.capacity.cpu}`, memGB: `${r.reserved?.memoryGB ?? 0}/${r.capacity.memoryGB}`, $hr: r.costPerHour })))],
  capacity: ["capacity --agents 20 --cpu 4 --mem 8 --vmCpu 16 --vmMem 64 --reserved 20", async () => out(await call("POST", "/capacity/estimate", { concurrentAgents: +(flags.agents ?? 20), cpuPerAgent: +(flags.cpu ?? 4), memoryPerAgentGB: +(flags.mem ?? 8), vmCpu: +(flags.vmCpu ?? 16), vmMemoryGB: +(flags.vmMem ?? 64), reservedPct: +(flags.reserved ?? 20) }))],
  harnesses: ["Harness discovery", async () => table(Object.values(await call("GET", "/harnesses?refresh=1")).map((h: any) => ({ id: h.harness, available: h.available, integration: h.integration?.active ?? h.integration?.preferred, version: h.version ?? "", auth: h.auth?.ok ? "ok" : h.auth?.detail ?? "", note: h.unsupportedReason ?? "" })))],
  components: ["Registry components", async () => table((await call("GET", "/registry/components")).components.map((c: any) => ({ id: c.metadata.id, lifecycle: c.metadata.lifecycle, provides: c.spec.provides.join(","), versions: (c.spec.versions ?? []).join(",") })))],
  events: ["events [--type t] [--limit n] [--follow]", async () => {
    if (flags.follow) {
      const token = bearer(API);
      const r = await fetch(API + "/events/stream", { headers: token ? { authorization: "Bearer " + token } : {} }); const dec = new TextDecoder(); let buf = "";
      for await (const chunk of r.body as any) { buf += dec.decode(chunk); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const block = buf.slice(0, i); buf = buf.slice(i + 2); const d = block.split("\n").find((l) => l.startsWith("data:")); if (d) { const e = JSON.parse(d.slice(5)); console.log(`${e.timestamp} ${e.eventType.padEnd(36)} ${e.workPackageId ?? ""} ${JSON.stringify(e.payload).slice(0, 100)}`); } } }
      return;
    }
    const r = await call("GET", `/events?limit=${flags.limit ?? 50}${flags.type ? "&type=" + flags.type : ""}`);
    for (const e of r.events) console.log(`${e.sequence} ${e.eventType.padEnd(36)} ${e.workPackageId ?? ""} ${JSON.stringify(e.payload).slice(0, 100)}`);
  }],
  gc: ["Garbage-collect released environments", async () => out(await call("POST", "/gc", {}))],
  prompts: ["prompts list | show <id> [--revision n] | render <id> [--sample s] [--file draft.md] [--revision n|--variant v] [--execution id] | diff <id> [--from n] [--to m] | trial <taskId> [--file draft.md] [--revision n|--variant v] [--harness h] | export <id> --revision n", async () => {
    const [sub, id] = pos;
    if (sub === "list" || !sub) return table((await call("GET", "/prompts")).map((p: any) => ({ id: p.id, used: p.usedIn, active: p.active,
      revisions: p.revisions, state: p.stale ? "stale" : p.modified ? "modified" : "default", variants: Object.keys(p.variants).join(",") })));
    if (sub === "trial") {
      if (!id) throw new Error("prompts trial needs a task id");
      console.error("Running the planner once: this uses model tokens and can take up to the planner timeout. No plan is made.");
      const r = await call("POST", "/prompts/planning.decompose/trial", { initiativeId: id, harness: flags.harness, variant: flags.variant,
        revision: flags.revision !== undefined ? Number(flags.revision) : undefined, ...(flags.file && { body: readFileSync(flags.file, "utf8").replace(/\n$/, "") }) });
      if (flags.json) return out(r);
      console.log(r.ok ? `✔ accepted: ${r.packages.length} step(s) in ${r.layers.length} layer(s) via ${r.via} (${Math.round(r.durationMs / 1000)} s)` : `✖ ${r.failure}: ${r.reason}`);
      r.layers.forEach((layer: string[], i: number) => console.log(`  layer ${i + 1}: ${layer.map(pkg => `${pkg} ${r.packages.find((x: any) => x.metadata.id === pkg)?.spec.title ?? ""}`).join(" | ")}`));
      return;
    }
    if (!id) throw new Error(`prompts ${sub} needs a prompt id`);
    const enc = encodeURIComponent(id);
    if (sub === "show") {
      const d = await call("GET", `/prompts/${enc}`);
      if (flags.json && !flags.revision) return out(d);
      const n = flags.revision !== undefined ? Number(flags.revision) : d.active;
      const r = d.revisions.find((x: any) => x.revision === n);
      if (!r) throw new Error(`${id} has no revision ${n}`);
      if (flags.json) return out(r);
      console.log(`# ${id} revision ${r.revision}${r.revision === d.active ? " (active)" : ""} — ${r.note}  ${r.digest}`);
      console.log(`# seed ${d.seed.version}; required partials: ${d.requiredPartials.join(", ") || "none"}; params: ${JSON.stringify(r.params)}`);
      return console.log(r.body);
    }
    if (sub === "render") {
      const r = await call("POST", `/prompts/${enc}/render`, { sample: flags.sample, executionId: flags.execution, variant: flags.variant,
        revision: flags.revision !== undefined ? Number(flags.revision) : undefined, ...(flags.file && { body: readFileSync(flags.file, "utf8").replace(/\n$/, "") }) });
      if (flags.json) return out(r);
      for (const problem of r.problems ?? []) console.error(`⚠ ${problem}`);
      if (r.text === null) process.exit(1);
      process.stdout.write(r.text + "\n");
      return;
    }
    if (sub === "diff") {
      const d = await call("GET", `/prompts/${enc}`);
      const pick = (n: number) => { const r = d.revisions.find((x: any) => x.revision === n); if (!r) throw new Error(`${id} has no revision ${n}`); return r; };
      const from = pick(flags.from !== undefined ? Number(flags.from) : 0), to = pick(flags.to !== undefined ? Number(flags.to) : d.active);
      console.log(`--- ${id} revision ${from.revision}\n+++ ${id} revision ${to.revision}`);
      if (JSON.stringify(from.params) !== JSON.stringify(to.params)) console.log(`params: ${JSON.stringify(from.params)} → ${JSON.stringify(to.params)}`);
      for (const { op, line } of lineDiff(from.body, to.body)) console.log(op + line);
      return;
    }
    if (sub === "export") {
      if (flags.revision === undefined) throw new Error("prompts export needs --revision n");
      const r = await call("POST", `/prompts/${enc}/export`, { revision: Number(flags.revision) });
      return flags.json ? out(r) : console.log(`wrote ${r.file} (version ${r.version}); open a pull request with it`);
    }
    throw new Error(`unknown prompts command ${sub}`);
  }],
};

if (!cmd || cmd === "help" || !commands[cmd]) {
  console.log("devstudio — SDLC Dev Studio CLI\n");
  for (const [k, [d]] of Object.entries(commands)) console.log(`  ${k.padEnd(12)} ${d}`);
  console.log("\nGlobal: --json   env DEVSTUDIO_API");
  process.exit(cmd && cmd !== "help" ? 1 : 0);
}
commands[cmd][1]().catch((e) => { console.error(`✖ ${e.message}${e.cause ? ` (${e.cause.code ?? e.cause.message}) — is the control plane running at ${API}?` : ""}`); process.exit(1); });
