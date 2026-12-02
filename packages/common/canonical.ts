import { createHash, randomUUID } from "node:crypto";

/** Deterministic JSON canonicalization (sorted keys, no undefined) — basis for all content digests (§15.1). */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalize(v === undefined ? null : v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(",")}}`;
}

export const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export const digestOf = (value: unknown) => `sha256:${sha256(canonicalize(value))}`;
export const shortDigest = (d: string) => d.replace("sha256:", "").slice(0, 12);

let counter = 0;
export function newId(prefix: string): string {
  counter = (counter + 1) % 1000;
  return `${prefix}-${Date.now().toString(36)}${counter.toString(36).padStart(2, "0")}${randomUUID().slice(0, 4)}`.toUpperCase();
}
export const nowIso = () => new Date().toISOString();
