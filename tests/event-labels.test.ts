import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { EVENT_CATALOG } from "../packages/contracts/index.ts";
import { eventLabel, LABELLED_EVENT_TYPES } from "../apps/studio-web/src/eventLabels.ts";

const root = resolve(import.meta.dirname, "..");

/** Every event type the server code names where it records an event (`eventType: …` or `emit("…")`). */
function emittedTypes(): Set<string> {
  const found = new Set<string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".ts")) {
        const text = readFileSync(path, "utf8");
        for (const m of text.matchAll(/\bemit\(\s*"([a-z][a-z_-]*(?:\.[a-z_]+)+)"/g)) found.add(m[1]);
        for (const line of text.split("\n").filter(l => /eventType: /.test(l)))
          for (const m of line.matchAll(/"([a-z][a-z_-]*(?:\.[a-z_]+)+)"/g)) found.add(m[1]);
      }
    }
  };
  for (const dir of ["packages", "apps/control-plane", "apps/runner-daemon"]) walk(join(root, dir));
  return found;
}

test("every event type the server records has a plain-language label", () => {
  const labelled = new Set(LABELLED_EVENT_TYPES);
  const missing = [...new Set([...EVENT_CATALOG, ...emittedTypes()])].filter(t => !labelled.has(t));
  assert.deepEqual(missing, [], `add a label in apps/studio-web/src/eventLabels.ts for: ${missing.join(", ")}`);
  for (const t of LABELLED_EVENT_TYPES) assert.doesNotMatch(eventLabel(t), /[._]/, `${t} label reads like a type name`);
});

test("an unknown event type still reads as words", () => {
  assert.equal(eventLabel("agent.execution.completed"), "Agent finished");
  assert.equal(eventLabel("widget.thing_happened"), "Widget thing happened");
  assert.equal(eventLabel(""), "Event");
});
