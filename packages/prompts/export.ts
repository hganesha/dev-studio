import { readFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { writeFileAtomic } from "../common/fsutil.ts";
import type { PromptId, PromptRegistry } from "./registry.ts";
import type { PromptRevision } from "./store.ts";

/**
 * "Export as seed" (docs/prompt-plan.md §7 Q1): writes a saved revision back as the git seed (registries/prompts/<id>.md),
 * so a wording tuned in the Studio can be proposed in a pull request and reviewed like code.
 *
 * The seed's front matter is kept, comments included; only its version (one minor step up, so overlays based on the old
 * seed show as stale) and its params change. The body is the revision's body, followed by the file's final newline.
 */
export function seedFileFor(registry: PromptRegistry, revision: PromptRevision): { text: string; version: string } {
  const id = revision.promptId as PromptId;
  const original = readFileSync(join(registry.dir, `${id}.md`), "utf8").replace(/\r\n/g, "\n");
  const match = original.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!match) throw new Error(`registries/prompts/${id}.md has no front matter`);
  const doc = YAML.parseDocument(match[1]);
  const version = nextMinor(registry.prompt(id).version);
  doc.set("version", version);
  for (const [name, value] of Object.entries(revision.params)) {
    if (doc.getIn(["params", name]) !== value) doc.setIn(["params", name], value);
  }
  return { text: `---\n${doc.toString().replace(/\n$/, "")}\n---\n${revision.body}\n`, version };
}

/** Writes the seed file into `dir` (the seeds directory by default) and says where. */
export function exportSeed(registry: PromptRegistry, revision: PromptRevision, dir = registry.dir) {
  const { text, version } = seedFileFor(registry, revision);
  const file = join(dir, `${revision.promptId}.md`);
  writeFileAtomic(file, text);
  return { file, version, bytes: Buffer.byteLength(text) };
}

function nextMinor(version: string) {
  const [major, minor] = version.split(".").map(part => Number.parseInt(part, 10));
  if (!Number.isInteger(major) || !Number.isInteger(minor)) throw new Error(`the seed version ${version} is not MAJOR.MINOR.PATCH`);
  return `${major}.${minor + 1}.0`;
}
