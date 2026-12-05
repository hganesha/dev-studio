import "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PROMPT_IDS, PromptRegistry, promptRegistry, renderTemplate } from "../packages/prompts/index.ts";
import { ROOT } from "../packages/common/fsutil.ts";

test("every prompt has a seed with front matter, and its locked partials are included", () => {
  const registry = promptRegistry();
  for (const id of PROMPT_IDS) {
    const seed = registry.prompt(id);
    assert.equal(seed.id, id);
    assert.match(seed.version, /^\d+\.\d+\.\d+$/);
    assert.ok(seed.description.length > 10, `${id} needs a description`);
    assert.equal(seed.source, `registries/prompts/${id}.md`);
    for (const partial of seed.requiredPartials) assert.ok(registry.partial(partial)?.locked, `${partial} is a locked partial`);
  }
  assert.deepEqual(registry.prompt("dispatch.task-brief").requiredPartials, ["brief.scope", "brief.deliverable", "brief.rules"]);
  assert.deepEqual(registry.prompt("planning.decompose").params, { pathLimitSingle: 300, pathLimitMulti: 150 });
  assert.equal(registry.criterionHelp("tests_pass"), "the verification command must exit 0 on a clean checkout");
  assert.equal(registry.criterionHelp("toString"), undefined, "only criteria in the file have help");
});

function copySeeds(edit: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "prompts-"));
  cpSync(resolve(ROOT, "registries/prompts"), dir, { recursive: true });
  edit(dir);
  return dir;
}
const rewrite = (file: string, from: string, to: string) => writeFileSync(file, readFileSync(file, "utf8").replace(from, to));

test("a seed that drops a required partial, names an unknown one or the wrong view is refused at load", () => {
  const cases: [(dir: string) => void, RegExp][] = [
    [dir => rewrite(join(dir, "dispatch.task-brief.md"), "{{> brief.rules}}", ""), /must include \{\{> brief\.rules\}\}/],
    [dir => rewrite(join(dir, "dispatch.task-brief.md"), "{{> brief.rules}}", "{{> brief.rulez}}\n{{> brief.rules}}"), /unknown partial brief\.rulez/],
    [dir => rewrite(join(dir, "planning.decompose.md"), "view: planning", "view: taskBrief"), /rendered from the planning view/],
    [dir => rewrite(join(dir, "partials/brief.rules.md"), "locked: true", "locked: false"), /partials are locked/],
    [dir => rmSync(join(dir, "dispatch.launch-wrapper.md")), /no seed for dispatch\.launch-wrapper/],
    [dir => rewrite(join(dir, "dispatch.launch-wrapper.md"), "---\nid:", "id:"), /starts with YAML front matter/],
    [dir => rewrite(join(dir, "dispatch.launch-wrapper.md"), "id: dispatch.launch-wrapper", "id: dispatch.launcher"), /does not match the file name/],
  ];
  for (const [edit, error] of cases) {
    const dir = copySeeds(edit);
    try { assert.throws(() => new PromptRegistry(dir), error); } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("rendering: no HTML escaping, values are not parsed as templates", () => {
  assert.equal(renderTemplate("{{a}} & {{b}}", { a: "<x> & \"y\"", b: "{{a}}" }), "<x> & \"y\" & {{a}}");
  assert.equal(renderTemplate("{{n}}", { n: 0 }), "0");
});

test("rendering: a partial on its own line stands for its lines; inline partials are inserted inline", () => {
  const partials = { p: "one\ntwo", q: "{{#x}}\nX\n{{/x}}\ndone", r: "in" };
  assert.equal(renderTemplate("a\n{{> p}}\nb", {}, partials), "a\none\ntwo\nb", "mid-template: the include line keeps its newline");
  assert.equal(renderTemplate("a\n{{> p}}", {}, partials), "a\none\ntwo", "at the end: no trailing newline is added");
  assert.equal(renderTemplate("a\n  {{> p}}\nb", {}, partials), "a\n  one\n  two\nb", "indentation applies to every line");
  assert.equal(renderTemplate("a {{> r}} b", {}, partials), "a in b");
  assert.equal(renderTemplate("{{> q}}", { x: true }, partials), "X\ndone", "standalone section lines inside a partial vanish");
  assert.equal(renderTemplate("{{> q}}", { x: false }, partials), "done");
  assert.throws(() => renderTemplate("{{> missing}}", {}, partials), /unknown partial "missing"/);
  assert.throws(() => renderTemplate("{{> loop}}", {}, { loop: "{{> loop}}" }), /includes itself/);
});
