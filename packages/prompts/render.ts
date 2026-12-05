import Mustache from "mustache";

/**
 * Prompt template rendering. Templates are Mustache with HTML escaping turned off, because prompts are plain text.
 *
 * Whitespace rules, which keep a rendered prompt byte for byte what the template shows:
 * - A body is the text after the front matter without the file's final newline, so a template ends where its last line ends.
 * - A partial tag on a line of its own (`{{> brief.rules}}`) is replaced by the partial's lines, keeping that line's newline
 *   and indentation. A partial tag inside a line is inserted inline.
 * - Every other Mustache rule applies as written: a section, inverted section or comment tag alone on its line removes that
 *   whole line, including its newline.
 */
const STANDALONE_PARTIAL = /^([ \t]*)\{\{>\s*([^\s}]+)\s*\}\}[ \t]*$/gm;
const MAX_DEPTH = 8;

/** Replaces each standalone partial line with the partial's lines, recursively. Unknown partials are an error. */
export function expandPartials(body: string, partials: Record<string, string>, depth = 0, trail: string[] = []): string {
  return body.replace(STANDALONE_PARTIAL, (_line, indent: string, name: string) => {
    const partial = partials[name];
    if (partial === undefined) throw new Error(`unknown partial "${name}"`);
    if (trail.includes(name) || depth >= MAX_DEPTH) throw new Error(`partial "${name}" includes itself`);
    const expanded = expandPartials(partial, partials, depth + 1, [...trail, name]);
    return indent ? expanded.split("\n").map(line => line && indent + line).join("\n") : expanded;
  });
}

/** Renders a template body against a view. Values are inserted as they are: nothing is escaped, and values are never parsed as templates. */
export function renderTemplate(body: string, view: object, partials: Record<string, string> = {}): string {
  return Mustache.render(expandPartials(body, partials), view, partials, { escape: value => String(value) });
}

/** Partial names a template refers to, standalone or inline. */
export function partialNames(body: string): string[] {
  return [...new Set([...body.matchAll(/\{\{>\s*([^\s}]+)\s*\}\}/g)].map(m => m[1]))];
}
