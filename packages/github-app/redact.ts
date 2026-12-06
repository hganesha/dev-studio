import { scrubSecrets } from "../persistence/secrets.ts";

/**
 * wave2-B1: what Studio keeps of text that came from GitHub (a check's summary, a failed job's log lines). Known values (every
 * stored secret, every installation token this process held) are replaced first, then anything shaped like a credential, then
 * the text is cut to a bound. The result is evidence for a person, never a log archive (docs/github-integration-plan.md §4).
 */
const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[secret]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})(?:\.[A-Za-z0-9_-]+)*/g, "[secret]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[secret]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[secret]"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, "[secret]"],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, "[secret]"],
  [/\b(authorization\s*[:=]\s*)(?:bearer|basic|token)\s+[^\s"']+/gi, "$1[secret]"],
  [/\b((?:password|passwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["']?)[^\s"'&]{4,}/gi, "$1[secret]"],
  [/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/g, "$1[secret]@"],
];

export function redact(text: string, known: Iterable<string> = [], max = 1200): string {
  // the whole text is redacted before it is cut (a cut through a credential would hide it from both checks)
  let out = scrubSecrets(text.slice(0, 256 * 1024), known);
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  // control characters (ANSI colours from a log) carry nothing a person reads
  out = out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

/**
 * The lines of a job log worth showing: the error lines GitHub Actions marks, else lines that say error or fail, else the
 * last few lines. Colours and timestamps are dropped; only the log's last 256 KiB is read.
 */
export function logExcerpt(log: string, known: Iterable<string> = []): string {
  const lines = log.slice(-256 * 1024).split(/\r?\n/).map(line => line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, "").trimEnd()).filter(Boolean);
  const marked = lines.filter(line => line.includes("##[error]"));
  const failing = marked.length ? marked : lines.filter(line => /\b(error|fail(ed|ure)?|exception)\b|✗|✕/i.test(line));
  // each line is redacted whole before it is cut, so a cut never leaves part of a credential behind
  const values = [...known];
  const picked = (failing.length ? failing : lines).slice(-12).map(line => redact(line.replace("##[error]", ""), values, 240));
  return redact(picked.join("\n"), [], 1500);
}
