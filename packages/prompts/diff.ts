/** A line diff of two template bodies: each line marked " " (both), "-" (only in `from`) or "+" (only in `to`). */
export function lineDiff(from: string, to: string): { op: " " | "-" | "+"; line: string }[] {
  const a = from.split("\n"), b = to.split("\n");
  // longest common subsequence, from the end, so the walk below goes forward
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  }
  const out: { op: " " | "-" | "+"; line: string }[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { out.push({ op: " ", line: a[i] }); i++; j++; }
    // removals before additions where either keeps the common subsequence, so a changed line reads "-old" then "+new"
    else if (i < a.length && (j === b.length || lcs[i + 1][j] >= lcs[i][j + 1])) out.push({ op: "-", line: a[i++] });
    else out.push({ op: "+", line: b[j++] });
  }
  return out;
}
