import type { CloudStore } from "../persistence/cloud-store.ts";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "../common/canonical.ts";

export type ObjectKind = "bundle" | "patch" | "checkpoint" | "artifact" | "backup";
export interface WorkspaceObject {
  workspace: string;
  kind: ObjectKind;
  sha256: string;
  size: number;
  expiresAt: number;
}

const kinds: ObjectKind[] = ["bundle", "patch", "checkpoint", "artifact", "backup"];
const validWorkspace = (id: string) => typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(id);

export function checkReference(workspace: string, ref: WorkspaceObject) {
  if (!ref || !validWorkspace(workspace) || workspace !== ref.workspace || !kinds.includes(ref.kind) ||
        typeof ref.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(ref.sha256) || !Number.isSafeInteger(ref.size) || ref.size < 0 ||
        !Number.isSafeInteger(ref.expiresAt)) throw new Error("invalid or foreign workspace object");
}

export function verifyBytes(ref: WorkspaceObject, bytes: Buffer) {
  if (bytes.length !== ref.size || sha256(bytes) !== ref.sha256) throw new Error("workspace object size or digest mismatch");
}

/** Immutable bytes on the controller's durable volume. The caller supplies its trusted scope separately from the reference. */
export class WorkspaceObjects {
  readonly root: string;
  constructor(dataDir: string, private now = Date.now, private cloud?: CloudStore) {
    this.root = join(dataDir, "objects");
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  private path(workspace: string, ref: WorkspaceObject) {
    checkReference(workspace, ref);
    this.cloud?.destination(workspace);
    if (ref.expiresAt <= this.now()) throw new Error("workspace object expired");
    return join(this.root, workspace, ref.kind, ref.expiresAt + "." + ref.sha256);
  }

  put(workspace: string, kind: ObjectKind, bytes: Buffer, expiresAt: number): WorkspaceObject {
    const ref = { workspace, kind, size: bytes.length, sha256: sha256(bytes), expiresAt };
    const path = this.path(workspace, ref);
    mkdirSync(join(this.root, workspace, kind), { recursive: true, mode: 0o700 });
    const temp = path + "." + randomUUID() + ".tmp";
    try {
      const fd = openSync(temp, "wx", 0o600);
      try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temp, path);
    } finally { rmSync(temp, { force: true }); }
    return ref;
  }

  /** Publish a reference only after both the local copy and the configured remote copy are durable. */
  async save(workspace: string, kind: ObjectKind, bytes: Buffer, expiresAt: number) {
    const ref = this.put(workspace, kind, bytes, expiresAt);
    if (this.cloud) await this.cloud.copy("upload", ref, this.path(workspace, ref));
    return ref;
  }

  async materialize(workspace: string, ref: WorkspaceObject) {
    const path = this.path(workspace, ref);
    if (!this.cloud || existsSync(path)) return;
    mkdirSync(join(this.root, workspace, ref.kind), { recursive: true, mode: 0o700 });
    const temp = path + "." + randomUUID() + ".tmp";
    try {
      await this.cloud.copy("download", ref, temp);
      verifyBytes(ref, readFileSync(temp));
      renameSync(temp, this.path(workspace, ref));
    } finally { rmSync(temp, { force: true }); }
  }

  async load(workspace: string, ref: WorkspaceObject) {
    await this.materialize(workspace, ref);
    return this.get(workspace, ref);
  }

  get(workspace: string, ref: WorkspaceObject): Buffer {
    const bytes = readFileSync(this.path(workspace, ref));
    verifyBytes(ref, bytes);
    return bytes;
  }

  /** For chunked transport, the receiver authenticates the complete byte sequence before using it. */
  readRange(workspace: string, ref: WorkspaceObject, offset: number, count: number) {
    const path = this.path(workspace, ref);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= ref.size || !Number.isSafeInteger(count) || count <= 0 ||
        statSync(path).size !== ref.size) throw new Error("invalid workspace object range or size");
    const chunk = Buffer.alloc(Math.min(count, ref.size - offset));
    const fd = openSync(path, "r");
    try {
      if (readSync(fd, chunk, 0, chunk.length, offset) !== chunk.length) throw new Error("incomplete workspace object");
      return chunk;
    } finally { closeSync(fd); }
  }

  sweep() {
    const now = this.now();
    let removed = 0;
    for (const scope of readdirSync(this.root, { withFileTypes: true })) {
      if (!scope.isDirectory() || !validWorkspace(scope.name)) continue;
      for (const kind of kinds) {
        const dir = join(this.root, scope.name, kind);
        if (!existsSync(dir)) continue;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const match = /^(\d+)\.[a-f0-9]{64}(?:\.[a-f0-9-]+\.tmp)?$/.exec(entry.name);
          if (entry.isFile() && match && Number(match[1]) <= now) {
            rmSync(join(dir, entry.name), { force: true });
            removed++;
          }
        }
      }
    }
    return removed;
  }
}
