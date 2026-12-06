// The platform's mutation/lease APIs are synchronous. Keep one PostgreSQL session on
// a dedicated thread so every call has a commit acknowledgement before returning.
import { workerData } from "node:worker_threads";
import { lstatSync, readFileSync } from "node:fs";
import pg from "pg";

const { port, signal, configFile } = workerData;
let client;
let revision;
let generation;
let closing = false;

function reply(result) {
  port.postMessage(result);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
}

function fence() {
  if (closing) return;
  Atomics.store(signal, 1, 1);
  Atomics.notify(signal, 0);
}

async function transaction(fn) {
  await client.query("BEGIN");
  try {
    const value = await fn();
    await client.query("COMMIT");
    return value;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

async function open({ id, seed }) {
  const info = lstatSync(configFile);
  if (!info.isFile() || info.size > 1024 * 1024 || (process.platform !== "win32" && (info.mode & 0o077))) {
    throw Error("private configuration file required");
  }
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  if (!config.host || !config.database || !config.user) throw Error("configuration");
  if (!config.host.startsWith("/") && !["localhost", "127.0.0.1", "::1"].includes(config.host) &&
      !(config.ssl === true || config.ssl?.rejectUnauthorized === true)) throw Error("tls");
  client = new pg.Client({
    host: config.host, user: config.user, database: config.database, port: config.port,
    password: config.password, ssl: config.ssl, application_name: "dev-studio-controller",
    connectionTimeoutMillis: 8000, statement_timeout: 15000, keepAlive: true,
  });
  client.on("error", fence);
  client.on("end", fence);
  await client.connect();
  // One active owner per installation database. A lost connection cannot reconnect
  // and inherit the lock, even if another controller has not acquired it yet.
  const lock = await client.query("SELECT pg_try_advisory_lock(473081, 1) AS owned");
  if (!lock.rows[0].owned) throw Error("busy");
  await client.query("SET search_path TO pg_catalog");
  return transaction(async () => {
    await client.query(`
      CREATE SCHEMA IF NOT EXISTS studio;
      CREATE TABLE IF NOT EXISTS studio.installation (
        singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
        id uuid NOT NULL, schema_version integer NOT NULL, generation bigint NOT NULL,
        revision bigint NOT NULL, state json NOT NULL, prompts json NOT NULL
      );
      CREATE TABLE IF NOT EXISTS studio.outbox (
        seq bigint PRIMARY KEY CHECK (seq > 0), event_id text UNIQUE NOT NULL, event json NOT NULL
      );
      CREATE TABLE IF NOT EXISTS studio.claims (
        generation bigint NOT NULL, epoch uuid NOT NULL, job_id text NOT NULL, runner_id text NOT NULL,
        operation text NOT NULL, deadline timestamptz NOT NULL,
        status text NOT NULL CHECK (status IN ('claimed', 'completed', 'abandoned')),
        PRIMARY KEY (epoch, job_id)
      );
    `);
    if (seed && !(await client.query("SELECT id FROM studio.installation")).rowCount) {
      await client.query("INSERT INTO studio.installation(id,schema_version,generation,revision,state,prompts) VALUES($1,1,0,0,$2,$3)",
        [id, JSON.stringify(seed.state), JSON.stringify(seed.prompts)]);
      await client.query(`INSERT INTO studio.outbox(seq,event_id,event)
        SELECT (e->>'sequence')::bigint, e->>'eventId', e FROM json_array_elements($1::json) AS e`, [JSON.stringify(seed.events)]);
    }
    const owner = await client.query(`UPDATE studio.installation SET generation=generation+1
      WHERE id=$1 AND schema_version=1 RETURNING generation, revision, state, prompts`, [id]);
    if (!owner.rowCount) throw Error("identity");
    const row = owner.rows[0];
    revision = row.revision;
    generation = row.generation;
    await client.query("UPDATE studio.claims SET status='abandoned' WHERE status='claimed' AND generation < $1", [generation]);
    const events = await client.query("SELECT event FROM studio.outbox ORDER BY seq");
    return { state: row.state, prompts: row.prompts, events: events.rows.map(r => r.event), generation };
  });
}

async function execute(command) {
  switch (command.type) {
    case "open": return open(command);
    case "ping": return (await client.query("SELECT 1")).rowCount;
    case "save": {
      const next = await transaction(async () => {
        const result = await client.query(`UPDATE studio.installation SET revision=revision+1,
          state=COALESCE($3::json,state), prompts=COALESCE($4::json,prompts)
          WHERE generation=$1 AND revision=$2 RETURNING revision`,
        [generation, revision, command.state, command.prompts]);
        if (!result.rowCount) throw Error("ownership");
        if (command.event) {
          const e = command.event;
          await client.query("INSERT INTO studio.outbox(seq,event_id,event) VALUES($1,$2,$3)", [e.sequence, e.eventId, e]);
        }
        return result.rows[0].revision;
      });
      revision = next;
      return true;
    }
    case "claim": {
      const result = await client.query(`INSERT INTO studio.claims(generation,epoch,job_id,runner_id,operation,deadline,status)
        SELECT generation,$2,$3,$4,$5,to_timestamp($6::double precision / 1000),'claimed'
        FROM studio.installation WHERE generation=$1 ON CONFLICT DO NOTHING`,
      [generation, command.epoch, command.id, command.runner, command.operation, command.deadline]);
      return result.rowCount === 1;
    }
    case "finish": {
      const result = await client.query(`UPDATE studio.claims SET status=$5 WHERE generation=$1 AND epoch=$2
        AND job_id=$3 AND runner_id=$4 AND status='claimed' AND ($5='abandoned' OR deadline > clock_timestamp())`,
      [generation, command.epoch, command.id, command.runner, command.status]);
      return result.rowCount === 1;
    }
    case "close":
      closing = true;
      await client.end();
      return true;
    default: throw Error("unknown command");
  }
}

port.on("message", async command => {
  try {
    reply({ ok: true, value: await execute(command) });
  } catch (error) {
    // PostgreSQL error details may include row data or credentials.
    const known = ["busy", "identity", "ownership", "configuration", "tls", "private configuration file required"];
    const reason = known.includes(error.message) ? error.message : /^[0-9A-Z]{5}$/.test(error.code) ? error.code : "connection or query failed";
    reply({ ok: false, reason });
  }
});
