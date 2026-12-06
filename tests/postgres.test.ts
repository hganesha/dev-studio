import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { PostgresPersistence } from "../packages/persistence/postgres.ts";
import { ALICE, connectedStudio, runFixtureTask } from "./github-fixture.ts";

// Never connect to an existing database. PostgreSQL only listens on our private socket.
test("PostgreSQL migration, job fences, outbox replay, controller loss and App recovery", {
  skip: process.env.DEVSTUDIO_TEST_POSTGRES !== "1", timeout: 180_000,
}, async t => {
  const root = mkdtempSync("/tmp/studio-pg-");
  const pg = (name: string, ...args: string[]) => execFileSync(name, args, { encoding: "utf8", timeout: 30_000 });
  const cluster = join(root, "db");
  let db: PostgresPersistence;
  let started = false;
  t.after(() => {
    db?.close();
    if (started) pg("pg_ctl", "-D", cluster, "-m", "fast", "-w", "stop");
    rmSync(root, { recursive: true, force: true });
  });
  pg("initdb", "-A", "trust", "-D", cluster, "--no-locale", "-E", "UTF8");
  pg("pg_ctl", "-D", cluster, "-o", `-k ${root} -h ''`, "-l", join(root, "pg.log"), "-w", "start");
  started = true;
  const config = join(root, "pg.json");
  const select = (sql: string) => pg("psql", "-h", root, "-d", "postgres", "-XAtc", sql).trim();
  const use = (database: string) => writeFileSync(config, JSON.stringify({ host: root, database, user: userInfo().username }), { mode: 0o600 });
  use("postgres");
  const { fx, p, connection, keyFile } = await connectedStudio(DATA);
  const [binding] = await p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101] }, ALICE);
  const { initiative, execution } = await runFixtureTask(p, binding.repositoryId);
  const batch = p.integration.enqueue(initiative.id, [execution.changeSetId!]);
  const seed = p.prompts.resolve("dispatch.task-brief");
  p.prompts.save(seed.id, { body: seed.body, note: "migration smoke" }, { type: "human", identity: "fixture" });
  p.stopHeartbeat();
  const dir = p.dataDir;
  const previous = readFileSync(p.store.path);
  db = new PostgresPersistence(dir, config, true);
  chmodSync(config, 0o644);
  assert.throws(() => new PostgresPersistence(dir, config), /private configuration file/);
  chmodSync(config, 0o600);
  assert.throws(() => new PostgresPersistence(dir, config), /busy/);
  assert.throws(() => new PostgresPersistence(dir, config, true), /already/);
  const open = () => createPlatform({ dataDir: dir, database: db, secretsKeyFile: keyFile,
    github: { fetcher: fx.fetcher, git: fx.git, now: () => fx.clock.now } });
  const first = await open();
  t.after(() => first.stopHeartbeat());
  assert.deepEqual(first.store.state.leases, JSON.parse(previous.toString()).leases);
  first.prompts.activate(seed.id, 1, { type: "human", identity: "fixture" });
  const jobs = first.remoteJobs;
  const runner = "owned-runner";
  const { epoch } = jobs.claim(runner);
  const reply = jobs.call(runner, "runtime", "inspect", null);
  const job = jobs.claim(runner, epoch).job!;
  assert.ok(job);
  assert.equal(jobs.claim(runner, epoch).job, null);
  assert.equal(db.claim(epoch, runner, job), false);
  assert.equal(jobs.complete("wrong", job.id, epoch, { ok: true, value: {} }), false);
  assert.equal(jobs.complete(runner, job.id, epoch, { ok: true, value: {} }), true);
  assert.equal(jobs.complete(runner, job.id, epoch, { ok: true, value: {} }), false);
  await reply;
  assert.ok(db.claim(epoch, runner, { ...job, id: "lost" }));
  fx.faults.afterPush = true;
  await assert.rejects(first.integration.process(batch.id, "pull-request"), /stopped after the push/);
  assert.equal(fx.pushes.length, 1);
  first.stopHeartbeat();
  const cursor = first.ledger.cursor;
  assert.equal(first.ledger.query({ after: cursor - 1 }).length, 1);
  select("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name='dev-studio-controller'");
  await waitFor(() => !db.healthy);
  assert.throws(() => first.store.flush(), /lost database ownership/);
  db.close();
  db = new PostgresPersistence(dir, config);
  assert.equal(select("SELECT status FROM studio.claims WHERE job_id='lost'"), "abandoned");
  assert.equal(db.finish(epoch, runner, "lost", "completed"), false);
  const restarted = await open();
  t.after(() => restarted.stopHeartbeat());
  assert.notEqual(restarted.remoteJobs.epoch, epoch);
  assert.equal(restarted.prompts.activeRevision(seed.id), 1);
  assert.deepEqual(restarted.ledger.query().slice(0, first.ledger.size), JSON.parse(JSON.stringify(first.ledger.query())));
  assert.equal((await restarted.integration.process(batch.id)).state, "published");
  assert.equal(fx.pushes.length, 1);
  assert.equal(fx.pulls.length, 1);
  assert.deepEqual(readFileSync(p.store.path), previous);
  restarted.stopHeartbeat();
  db.close();
  const snapshot = join(root, "volume");
  const volume = (action: string) => execFileSync(process.execPath, ["--import", "tsx", "scripts/hosted-backup.ts", action, snapshot], {
    encoding: "utf8", stdio: "pipe", env: { ...process.env, DEVSTUDIO_DATA: dir, DEVSTUDIO_POSTGRES_FILE: config, DEVSTUDIO_SECRETS_KEY_FILE: keyFile },
  });
  assert.match(volume("backup"), /Backed up/);
  const backup = join(root, "backup");
  pg("pg_dump", "-h", root, "-Fc", "-f", backup, "postgres");
  pg("createdb", "-h", root, "restored");
  pg("pg_restore", "-h", root, "--exit-on-error", "-d", "restored", backup);
  const old = dir + "-before-recovery";
  renameSync(dir, old);
  t.after(() => rmSync(old, { recursive: true, force: true }));
  // The same database installation at a different point in time is unsafe.
  select("UPDATE studio.installation SET prompts='{}'");
  assert.throws(() => volume("restore"), /does not match this volume/);
  use("restored");
  assert.match(volume("restore"), /Restored/);
  db = new PostgresPersistence(dir, config);
  assert.deepEqual(db.initial.state.deliveries, JSON.parse(JSON.stringify(restarted.store.state.deliveries)));
  assert.equal(db.initial.events.at(-1)?.sequence, restarted.ledger.cursor);
  assert.equal(db.initial.state.batches?.[batch.id].validatedHead, restarted.store.state.batches[batch.id].validatedHead);

  // A standby on the same protected mount must stay unready until both locks transfer.
  db.close();
  const auth = join(root, "identities.json");
  const token = randomBytes(32).toString("hex");
  writeFileSync(auth, JSON.stringify([{ id: "qa", role: "admin", token }]), { mode: 0o600 });
  const launch = () => {
    const child = spawn(process.execPath, ["--import", "tsx", "apps/control-plane/src/server.ts"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, DEVSTUDIO_DATA: dir, PORT: "0", DEVSTUDIO_HOST: "127.0.0.1",
        DEVSTUDIO_AUTH_FILE: auth, DEVSTUDIO_POSTGRES_FILE: config, DEVSTUDIO_SECRETS_KEY_FILE: keyFile,
        DEVSTUDIO_GITHUB_CI_POLL_SECONDS: "0", DEVSTUDIO_STANDBY: "1" },
    });
    let log = "";
    child.stdout.on("data", bytes => { log += bytes; });
    child.stderr.on("data", bytes => { log += bytes; });
    const ready = async () => {
      await waitFor(() => child.exitCode !== null || log.includes("control plane on"), 30_000);
      assert.equal(child.exitCode, null, log);
      return JSON.parse(readFileSync(join(dir, ".controller-ready.json"), "utf8")).receipt.api as string;
    };
    return { child, ready, waiting: () => log.includes("waiting for controller ownership") };
  };
  const active = launch();
  let standby: ReturnType<typeof launch> | undefined;
  try {
    const base = await active.ready();
    const headers = { authorization: "Bearer " + token };
    const before = await fetch(base + "/events", { headers }).then(r => r.json());
    const lastSequence = before.events.at(-1).sequence;
    standby = launch();
    await waitFor(standby.waiting, 10_000);
    assert.ok((await fetch(base + "/startup", { headers })).ok);
    active.child.kill("SIGKILL");
    const recovered = await standby.ready();
    const deliveries = await fetch(recovered + "/deliveries", { headers }).then(r => r.json());
    assert.equal(deliveries.length, 1);
    const stream = await fetch(recovered + "/events/stream", { headers: { ...headers, "Last-Event-ID": String(lastSequence - 1) },
      signal: AbortSignal.timeout(10_000) });
    const reader = stream.body!.getReader();
    try {
      const firstFrame = await reader.read();
      assert.ok(new TextDecoder().decode(firstFrame.value).startsWith("id: " + lastSequence + "\n"));
    } finally { await reader.cancel(); }
  } finally {
    for (const entry of [active, standby]) {
      if (entry && entry.child.exitCode === null && entry.child.signalCode === null) {
        const stopped = once(entry.child, "exit");
        entry.child.kill("SIGTERM");
        await stopped;
      }
    }
  }
});
