import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { claimProfile } from "../apps/control-plane/src/profile-lock.ts";
import { PostgresPersistence } from "../packages/persistence/postgres.ts";
import { digestOf } from "../packages/common/canonical.ts";

const [action, destination] = process.argv.slice(2);
const file = process.env.DEVSTUDIO_POSTGRES_FILE;
const dir = process.env.DEVSTUDIO_DATA;
if (!file || !dir || !["import", "verify", "export"].includes(action) || (action === "export") !== !!destination) {
  throw Error("Set DEVSTUDIO_DATA and DEVSTUDIO_POSTGRES_FILE, then use import, verify or export <new-directory>.");
}

const owner = await claimProfile(resolve(dir), false);
if (owner.kind !== "owner") throw Error("Stop the controller first.");
let db: PostgresPersistence | undefined;
try {
  db = new PostgresPersistence(resolve(dir), file, action === "import");
  const { state, events, prompts } = db.initial;
  if (action === "export") {
    mkdirSync(destination, { mode: 0o700 });
    const write = (name: string, data: string) => writeFileSync(join(destination, name), data, { flag: "wx", mode: 0o600 });
    write("operational.json", JSON.stringify(state));
    write("prompts.json", JSON.stringify(prompts));
    write("events.jsonl", events.map(event => JSON.stringify(event) + "\n").join(""));
  }
  console.log(JSON.stringify({
    action, digest: digestOf({ state, prompts, events }), events: events.length, cursor: events.at(-1)?.sequence ?? 0,
    attempts: Object.keys(state.executions ?? {}).length, leases: Object.keys(state.leases ?? {}).length,
    deliveries: Object.keys(state.deliveries ?? {}).length, githubOperations: Object.keys(state.githubOperations ?? {}).length,
    promptChanges: prompts.audit?.length ?? 0,
  }));
} finally {
  try { db?.close(); } finally { owner.release(); }
}
