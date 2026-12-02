/** Scope glob matching for work-package writable/protected paths (§6.1, §34). */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") { re += ".*"; i++; if (glob[i + 1] === "/") i++; }
      else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}
export const matchesAny = (path: string, globs: string[]) => globs.some((g) => globToRegExp(g).test(path));

/** Static prefix of a glob, used for conservative overlap detection. */
const staticPrefix = (g: string) => g.split(/[*?]/)[0];
export function globsOverlap(a: string, b: string): boolean {
  const pa = staticPrefix(a), pb = staticPrefix(b);
  if (!a.includes("*") && !b.includes("*")) return a === b;
  return pa.startsWith(pb) || pb.startsWith(pa);
}
