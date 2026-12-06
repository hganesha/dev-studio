import { MessageChannel, Worker, receiveMessageOnPort } from "node:worker_threads";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { writeJsonAtomic } from "../common/fsutil.ts";
import type { EngineeringEvent } from "../contracts/index.ts";
import type { PromptState } from "../prompts/store.ts";
import type { OperationalState } from "./store.ts";
import type { RunnerJob } from "../runner-transport/jobs.ts";

interface ProfileData {
  state: Partial<OperationalState>;
  prompts: Partial<PromptState>;
  events: EngineeringEvent[];
}

function readSeed(dir: string): ProfileData {
  const read = (name: string) => {
    const file = join(dir, name);
    return existsSync(file) ? readFileSync(file, "utf8") : undefined;
  };
  const state = JSON.parse(read("operational.json") ?? "{}");
  const prompts = JSON.parse(read("prompts.json") ?? "{}");
  if (![state, prompts].every(v => v && typeof v === "object" && !Array.isArray(v))) throw Error("Invalid Studio profile");
  const events: EngineeringEvent[] = [];
  for (const line of (read("events.jsonl") ?? "").split("\n")) {
    if (!line.trim()) continue;
    const e = JSON.parse(line);
    if (!e.eventId || !Number.isSafeInteger(e.sequence) || e.sequence <= (events.at(-1)?.sequence ?? 0)) {
      throw Error("Invalid or unordered event in Studio migration");
    }
    events.push(e);
  }
  return { state, prompts, events };
}

const marker = ".studio-postgres.json";
export function databaseProfile(dir: string) {
  return existsSync(join(dir, marker)) || existsSync(join(dir, marker + ".pending"));
}

export interface JobJournal {
  claim(epoch: string, runner: string, job: RunnerJob): boolean;
  finish(epoch: string, runner: string, id: string, status: "completed" | "abandoned"): boolean;
}

/** An installation owns one PostgreSQL database. Profiles carry only its identity. */
export class PostgresPersistence implements JobJournal {
  private readonly channel = new MessageChannel();
  private readonly signal = new Int32Array(new SharedArrayBuffer(8));
  private readonly worker: Worker;
  private closed = false;
  readonly initial: ProfileData & { generation: string };
  private prompts: Partial<PromptState>;

  constructor(dir: string, configFile: string, migrate = false) {
    const file = join(dir, marker);
    const existing = existsSync(file);
    if (existing && migrate) throw Error("This profile already uses PostgreSQL.");
    if (!existing && !migrate) throw Error("Run the PostgreSQL import on the stopped profile before startup.");
    const pending = file + ".pending";
    const identityFile = existing ? file : pending;
    const id = existsSync(identityFile) ? JSON.parse(readFileSync(identityFile, "utf8")).id : randomUUID();
    const seed = existing ? undefined : readSeed(dir);
    // Preserve the proposed installation ID across loss of the initial COMMIT reply.
    if (seed) writeJsonAtomic(pending, { id });
    this.worker = new Worker(new URL("./postgres-worker.mjs", import.meta.url), {
      execArgv: [], workerData: { configFile, port: this.channel.port2, signal: this.signal }, transferList: [this.channel.port2],
    });
    this.worker.on("error", () => Atomics.store(this.signal, 1, 1));
    try {
      this.initial = this.request({ type: "open", id, seed });
      this.prompts = this.initial.prompts;
      if (seed) {
        const restored = { state: this.initial.state, prompts: this.prompts, events: this.initial.events };
        if (JSON.stringify(restored) !== JSON.stringify(seed)) throw Error("PostgreSQL migration verification failed.");
        renameSync(pending, file);
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private request<T>(message: object): T {
    if (!this.healthy) throw Error("Studio lost database ownership.");
    Atomics.store(this.signal, 0, 0);
    this.channel.port1.postMessage(message);
    const timedOut = Atomics.wait(this.signal, 0, 0, 30000) === "timed-out";
    const response = receiveMessageOnPort(this.channel.port1)?.message;
    if (timedOut || !response?.ok) {
      Atomics.store(this.signal, 1, 1);
      throw Error("Studio PostgreSQL operation failed: " + (response?.reason ?? "no acknowledgement"));
    }
    return response.value;
  }

  get healthy() { return !this.closed && Atomics.load(this.signal, 1) === 0; }
  ping() { this.request({ type: "ping" }); }
  save(state: OperationalState, event?: EngineeringEvent) {
    this.request({ type: "save", state: JSON.stringify(state), event });
  }
  readPrompts() { return structuredClone(this.prompts); }
  savePrompts(prompts: PromptState) {
    this.request({ type: "save", prompts: JSON.stringify(prompts) });
    this.prompts = structuredClone(prompts);
  }
  claim(epoch: string, runner: string, { id, operation, deadline }: RunnerJob): boolean {
    // Record ownership only. Job input can include a temporary command credential.
    return this.request({ type: "claim", epoch, runner, id, operation, deadline });
  }
  finish(epoch: string, runner: string, id: string, status: "completed" | "abandoned"): boolean {
    return this.request({ type: "finish", epoch, runner, id, status });
  }
  close() {
    if (this.closed) return;
    try { if (this.healthy) this.request({ type: "close" }); }
    finally {
      this.closed = true;
      this.channel.port1.close();
      void this.worker.terminate();
    }
  }
}
