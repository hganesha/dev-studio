import type { OperationalStore } from "../persistence/store.ts";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { EventEmitter } from "node:events";
import { DATA_DIR, ensureDir } from "../common/fsutil.ts";
import { newId, nowIso } from "../common/canonical.ts";
import type { EngineeringEvent } from "../contracts/index.ts";

/** Append-only engineering event ledger (§37, §38). Duplicate-safe by eventId. */
export class EventLedger extends EventEmitter {
  readonly path: string;
  private events: EngineeringEvent[] = [];
  private ids = new Set<string>();
  private seq = 0;

  constructor(dir = DATA_DIR, private store?: OperationalStore) {
    super();
    this.setMaxListeners(200);
    ensureDir(dir);
    this.path = resolve(dir, "events.jsonl");
    if (store?.database) {
      this.events = [...store.database.initial.events];
      this.ids = new Set(this.events.map(e => e.eventId));
      this.seq = this.events.at(-1)?.sequence ?? 0;
    } else if (existsSync(this.path)) {
      for (const line of readFileSync(this.path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try { const e = JSON.parse(line) as EngineeringEvent; this.events.push(e); this.ids.add(e.eventId); this.seq = Math.max(this.seq, e.sequence ?? 0); } catch { /* skip torn line */ }
      }
    }
  }

  emitEvent(e: Omit<EngineeringEvent, "eventId" | "timestamp" | "sequence" | "correlationId" | "artifactRefs" | "actor"> &
    Partial<Pick<EngineeringEvent, "eventId" | "correlationId" | "artifactRefs" | "actor">>): EngineeringEvent {
    const sequence = this.seq + 1;
    const event: EngineeringEvent = {
      eventId: e.eventId ?? newId("EVT"),
      timestamp: nowIso(),
      sequence,
      correlationId: e.correlationId ?? e.executionId ?? e.initiativeId,
      artifactRefs: e.artifactRefs ?? [],
      actor: e.actor ?? { type: "system", identity: "control-plane" },
      ...e,
    } as EngineeringEvent;
    if (this.ids.has(event.eventId)) return event; // duplicate-safe
    if (this.store?.database) this.store.database.save(this.store.state, event);
    else appendFileSync(this.path, JSON.stringify(event) + "\n");
    this.seq = sequence;
    this.ids.add(event.eventId);
    this.events.push(event);
    this.emit("event", event);
    return event;
  }

  query(f: { executionId?: string; initiativeId?: string; workPackageId?: string; type?: string; after?: number; limit?: number } = {}) {
    let r = this.events;
    if (f.executionId) r = r.filter((e) => e.executionId === f.executionId);
    if (f.initiativeId) r = r.filter((e) => e.initiativeId === f.initiativeId);
    if (f.workPackageId) r = r.filter((e) => e.workPackageId === f.workPackageId);
    if (f.type) r = r.filter((e) => e.eventType.startsWith(f.type!));
    if (f.after !== undefined) r = r.filter((e) => (e.sequence ?? 0) > f.after!);
    return f.limit ? r.slice(-f.limit) : r;
  }
  get size() { return this.events.length; }
  get cursor() { return this.seq; }
}
