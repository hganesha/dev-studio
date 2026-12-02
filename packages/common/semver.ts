/**
 * Minimal semver-compatible constraint engine for toolchain-level resolution (§11.1).
 * Application-level package solving is intentionally delegated to native package managers.
 * Supports: exact ("21", "22.11.0"), x-ranges ("22.x"), comparators (>=, >, <=, <, =),
 * caret (^), tilde (~), AND (space / comma) and OR (||).
 */
export type Ver = [number, number, number];

export function parseVersion(v: string): Ver | null {
  const m = String(v).trim().replace(/^v/i, "").match(/^(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?/);
  if (!m) return null;
  const n = (s?: string) => (s === undefined || s === "x" || s === "*" ? 0 : parseInt(s, 10));
  return [n(m[1]), n(m[2]), n(m[3])];
}

export function compare(a: string, b: string): number {
  const pa = parseVersion(a) ?? [0, 0, 0], pb = parseVersion(b) ?? [0, 0, 0];
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

function precision(v: string): number {
  const parts = v.trim().replace(/^v/i, "").split(".").filter((p) => p !== "x" && p !== "*" && p !== "");
  return Math.min(parts.length, 3);
}

function satisfiesComparator(version: string, comp: string): boolean {
  comp = comp.trim();
  if (!comp || comp === "*" || comp === "latest" || comp === "approved-stable" || comp === "lts") return true;
  const m = comp.match(/^(>=|<=|>|<|=|\^|~)?\s*(.+)$/);
  if (!m) return false;
  const op = m[1] ?? "", target = m[2];
  const v = parseVersion(version), t = parseVersion(target);
  if (!v || !t) return false;
  const c = compare(version, target);
  const p = precision(target);
  switch (op) {
    case ">=": return c >= 0;
    case ">": return c > 0;
    case "<=": return c <= 0;
    case "<": return c < 0;
    case "^": {
      if (c < 0) return false;
      if (t[0] > 0 || p === 1) return v[0] === t[0];
      if (t[1] > 0 || p === 2) return v[0] === 0 && v[1] === t[1];
      return v[0] === 0 && v[1] === 0 && v[2] === t[2];
    }
    case "~": return c >= 0 && v[0] === t[0] && (p < 2 || v[1] === t[1]);
    default: // exact / partial match ("22" matches 22.x.y)
      for (let i = 0; i < p; i++) if (v[i] !== t[i]) return false;
      return true;
  }
}

export function satisfies(version: string, constraint?: string): boolean {
  if (!constraint) return true;
  return constraint.split("||").some((alt) =>
    alt.trim().replace(/\s*(>=|<=|>|<|=)\s*/g, " $1").split(/[\s,]+/).filter(Boolean).every((c) => satisfiesComparator(version, c)));
}

/** Highest available version satisfying every constraint, or null on conflict. */
export function maxSatisfying(versions: string[], constraints: (string | undefined)[]): string | null {
  const ok = versions.filter((v) => constraints.every((c) => satisfies(v, c)));
  if (!ok.length) return null;
  return ok.sort(compare)[ok.length - 1];
}

/** Normalizes ecosystem version syntax (e.g. Maven "[17,)" or Python ">=3.11,<3.13") into this engine's syntax. */
export function normalizeConstraint(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let s = raw.trim();
  const mvn = s.match(/^\[([\d.]+)\s*,\s*([\d.]*)\)$/);
  if (mvn) return mvn[2] ? `>=${mvn[1]} <${mvn[2]}` : `>=${mvn[1]}`;
  s = s.replace(/^lts\/\*$/i, "lts").replace(/^v/i, "").replace(/\.x$/, "").replace(/==/g, "=").replace(/~=/g, "~");
  return s;
}
