import { setTimeout as delay } from "node:timers/promises";
import { sha256 } from "../common/canonical.ts";
import { verifyBytes, type WorkspaceObject, type WorkspaceObjects } from "../artifact-store/workspace-objects.ts";
import type { WorkspaceTransfer } from "./jobs.ts";

export const CHUNK_BYTES = 512 * 1024;
export const MAX_SOURCE_BYTES = 256 * 1024 * 1024;
export const MAX_DIFF_BYTES = 32 * 1024 * 1024; // also bounded by the Git child process buffer
export const TRANSFER_LIFETIME_MS = 60 * 60_000;

export interface TransferScope { studioWorkspaceId: string; projectId?: string }
export interface RunnerGrants { workspaces?: string[]; projects?: string[] }
export function granted(scope: TransferScope, grants: RunnerGrants) {
  const workspaces = grants.workspaces ?? ["default"];
  return (workspaces.includes("*") || workspaces.includes(scope.studioWorkspaceId)) &&
    (!grants.projects || !!scope.projectId && grants.projects.includes(scope.projectId));
}

export type ChunkRequest =
  | { op: "read"; slot: "bundle" | "patch"; offset: number }
  | { op: "write"; offset: number; size: number; sha256: string; data: string };

export async function readSource(objects: WorkspaceObjects, workspace: string, source: WorkspaceTransfer, input: ChunkRequest) {
  if (input.op !== "read" || !["bundle", "patch"].includes(input.slot)) throw new Error("expected a source object request");
  const ref = source[input.slot];
  if (typeof ref === "string") throw new Error("source is inline");
  await objects.materialize(workspace, ref);
  return { data: objects.readRange(workspace, ref, input.offset, CHUNK_BYTES).toString("base64") };
}

/** One bounded upload per claimed collect job. Lost replies can repeat a chunk without appending it twice. */
export class PatchUpload {
  private chunks: Buffer[] = [];
  private received = 0;
  private digest?: string;
  private size?: number;
  private ref?: WorkspaceObject;
  private saving?: Promise<WorkspaceObject>;
  constructor(private objects: WorkspaceObjects, private workspace: string, private checkpoint: boolean) {}

  append(input: ChunkRequest) {
    if (input.op !== "write" || !Number.isSafeInteger(input.size) || input.size < 1 || input.size > MAX_DIFF_BYTES ||
        !Number.isSafeInteger(input.offset) || input.offset < 0 || input.offset > this.received || input.offset >= input.size ||
        input.offset % CHUNK_BYTES || !/^[a-f0-9]{64}$/.test(input.sha256) || typeof input.data !== "string" ||
        input.data.length > 4 * Math.ceil(CHUNK_BYTES / 3) || this.digest && (this.digest !== input.sha256 || this.size !== input.size)) {
      throw new Error("invalid patch upload");
    }
    const chunk = Buffer.from(input.data, "base64");
    if (chunk.length !== Math.min(CHUNK_BYTES, input.size - input.offset) || chunk.toString("base64") !== input.data) {
      throw new Error("invalid patch chunk");
    }
    if (input.offset < this.received) {
      if (!chunk.equals(this.chunks[input.offset / CHUNK_BYTES])) throw new Error("conflicting patch retry");
    } else {
      this.digest = input.sha256;
      this.size = input.size;
      this.chunks.push(chunk);
      this.received += chunk.length;
    }
    if (this.received === this.size && !this.ref) {
      const bytes = Buffer.concat(this.chunks);
      if (sha256(bytes) !== this.digest) throw new Error("uploaded patch digest mismatch");
      this.saving ??= this.objects.save(this.workspace, this.checkpoint ? "checkpoint" : "patch", bytes, Date.now() + TRANSFER_LIFETIME_MS)
        .finally(() => { this.saving = undefined; });
      return this.saving.then(ref => {
        this.ref = ref;
        return { received: this.received, ref };
      });
    }
    return { received: this.received, ref: this.ref };
  }

  resolve(ref: WorkspaceObject): string {
    const expected = this.ref;
    if (!expected || !ref || ref.workspace !== expected.workspace || ref.kind !== expected.kind ||
        ref.sha256 !== expected.sha256 || ref.size !== expected.size || ref.expiresAt !== expected.expiresAt) {
      throw new Error("unassigned runner patch object");
    }
    const bytes = this.objects.get(this.workspace, expected);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  }
}

type Post = (path: string, body: unknown) => Promise<any>;
export function workerObjects(runnerId: string, jobId: string, { post, epoch }: { post: Post; epoch: string }) {
  const path = "/runners/" + encodeURIComponent(runnerId) + "/jobs/" + encodeURIComponent(jobId) + "/objects";
  async function send(body: ChunkRequest) {
    for (let attempt = 0; ; attempt++) {
      try { return await post(path, { epoch, ...body }); }
      catch (error: any) {
        if (attempt >= 2 || error.status && error.status < 500) throw error;
        await delay(100 * (attempt + 1));
      }
    }
  }
  return {
    async read(slot: "bundle" | "patch", ref: WorkspaceObject) {
      if (ref.kind !== slot || !Number.isSafeInteger(ref.size) || ref.size < 1 ||
          ref.size > (slot === "bundle" ? MAX_SOURCE_BYTES : MAX_DIFF_BYTES) || ref.expiresAt <= Date.now()) {
        throw new Error("invalid or expired source object");
      }
      const parts: Buffer[] = [];
      for (let offset = 0; offset < ref.size; offset += CHUNK_BYTES) {
        const { data } = await send({ op: "read", slot, offset });
        const bytes = Buffer.from(data, "base64");
        if (bytes.length !== Math.min(CHUNK_BYTES, ref.size - offset)) throw new Error("incomplete source object");
        parts.push(bytes);
      }
      const bytes = Buffer.concat(parts);
      verifyBytes(ref, bytes);
      return bytes;
    },
    async write(bytes: Buffer): Promise<WorkspaceObject> {
      if (!bytes.length || bytes.length > MAX_DIFF_BYTES) throw new Error("remote workspace patch exceeds 32 MiB");
      const digest = sha256(bytes);
      let ref: WorkspaceObject | undefined;
      for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
        const data = bytes.subarray(offset, offset + CHUNK_BYTES).toString("base64");
        const reply = await send({ op: "write", offset, size: bytes.length, sha256: digest, data });
        if (reply.received !== Math.min(bytes.length, offset + CHUNK_BYTES)) throw new Error("invalid upload acknowledgement");
        ref = reply.ref;
      }
      if (!ref || ref.sha256 !== digest || ref.size !== bytes.length) throw new Error("missing or invalid uploaded patch reference");
      return ref;
    },
  };
}
