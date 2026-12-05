import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { digestOf, sha256 } from "../common/canonical.ts";
import type { BundleSnapshot } from "./bundles.ts";

/**
 * Staging (B3.4): materialize an approved snapshot into the harness discovery path inside the checkout. The snapshot comes
 * from the artifact store by digest, every file is checked against its approved SHA-256 as it is written, and the copy is
 * made read-only (files 0444, directories 0555). Nothing here touches Git: the workspace manager keeps staged paths out of
 * scope checks, patches and delivery commits.
 */
export class StagingError extends Error {}

/** Refuses a path whose existing components include a link, or whose final directory is already present (a name collision). */
function checkTarget(root: string, rel: string) {
  const parts = rel.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const at = parts.slice(0, i).join("/");
    const path = join(root, at);
    if (!existsSync(path) && !isLink(path)) return;
    const st = lstatSync(path);
    if (st.isSymbolicLink()) throw new StagingError(`${at} is a symbolic link in the checkout; staging there could write outside it`);
    if (!st.isDirectory()) throw new StagingError(`${at} exists in the checkout and is not a directory`);
    if (i === parts.length) throw new StagingError(`name collision: ${rel} already exists in the checkout`);
  }
}
const isLink = (path: string) => { try { return lstatSync(path).isSymbolicLink(); } catch { return false; } };

export interface StagedCopy { path: string; digest: string; readOnly: boolean; files: string[] }

export function stageSnapshot(root: string, rel: string, snapshot: BundleSnapshot, expectedDigest: string): StagedCopy {
  if (digestOf(snapshot) !== expectedDigest) throw new StagingError(`snapshot does not match the approved digest ${expectedDigest}`);
  checkTarget(root, rel);
  const target = join(root, rel);
  mkdirSync(target, { recursive: true });
  const dirs = new Set<string>([target]);
  for (const file of snapshot.files) {
    const bytes = Buffer.from(file.content, "base64");
    if (sha256(bytes) !== file.sha256) throw new StagingError(`${file.path} does not match its approved SHA-256`);
    const out = join(target, file.path);
    mkdirSync(dirname(out), { recursive: true });
    for (let d = dirname(out); d.startsWith(target) && d !== target; d = dirname(d)) dirs.add(d);
    writeFileSync(out, bytes, { mode: file.role === "script" ? 0o555 : 0o444, flag: "wx" });
  }
  let readOnly = true;
  // deepest first, so a parent is locked only after its children are written
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) { try { chmodSync(d, 0o555); } catch { readOnly = false; } }
  return { path: rel, digest: expectedDigest, readOnly, files: snapshot.files.map(f => f.path) };
}

/** True when the staged copy still holds exactly the approved files and bytes. */
export function stagedIntact(root: string, rel: string, snapshot: BundleSnapshot): boolean {
  const target = join(root, rel);
  if (!existsSync(target) || lstatSync(target).isSymbolicLink()) return false;
  const found: string[] = [];
  const walk = (sub: string): boolean => {
    for (const name of readdirSync(join(target, sub))) {
      const p = sub ? `${sub}/${name}` : name;
      const st = lstatSync(join(target, p));
      if (st.isSymbolicLink()) return false;
      if (st.isDirectory()) { if (!walk(p)) return false; } else found.push(p);
    }
    return true;
  };
  if (!walk("")) return false;
  const expected = new Map(snapshot.files.map(f => [f.path, f.sha256]));
  return found.length === expected.size && found.every(p => expected.get(p) === sha256(readFileSync(join(target, p))));
}

/** Makes a staged tree writable again so the workspace can be removed. */
export function unlockStaged(root: string, rel: string) {
  const target = join(root, rel);
  if (!existsSync(target) || lstatSync(target).isSymbolicLink()) return;
  const walk = (p: string) => {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) { chmodSync(p, 0o755); for (const name of readdirSync(p)) walk(join(p, name)); }
    else chmodSync(p, 0o644);
  };
  walk(target);
}
