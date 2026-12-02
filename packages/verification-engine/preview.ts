import sanitizeHtml from "sanitize-html";
import type { ExecutionEvidence, WorkflowChecks } from "../contracts/index.ts";
import type { VerifyContext } from "./workflows.ts";

const MAX_PREVIEW_BYTES = 512 * 1024;
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

function previewDocument(html: string) {
  const markup = sanitizeHtml(html, {
    allowedTags: [...sanitizeHtml.defaults.allowedTags, "button", "img", "style"],
    allowedAttributes: {
      "*": ["class", "id", "style", "role", "title", "aria-*"],
      img: ["src", "alt", "height", "width"],
    },
    allowedSchemes: ["data"],
    allowProtocolRelative: false,
    allowVulnerableTags: true, // Inline CSS is confined to a scriptless iframe with an offline CSP.
    parseStyleAttributes: false,
    nestingLimit: 48,
  }).trim();
  if (!markup) return "";
  const policy = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="' + policy + '"></head><body>' + markup + '</body></html>';
}

export async function capturePreview(
  ctx: VerifyContext, spec: NonNullable<WorkflowChecks["preview"]>,
): Promise<NonNullable<ExecutionEvidence["preview"]>> {
  const { path, build } = spec;
  const fail = (error: string) => ({ path, error });
  if (!ctx.candidate) return fail("Preview requires a verified candidate commit.");
  try {
    const command = [
      "set -e",
      ...(build ? ["sh -c " + quote(build) + " >&2 || exit 10"] : []),
      "entry=" + quote(path),
      'resolved=$(realpath "$entry") && [ "$resolved" = "$(pwd -P)/$entry" ] && [ -f "$resolved" ] || exit 11',
      `head -c ${MAX_PREVIEW_BYTES + 1} "$resolved"`,
    ].join("\n");
    const result = await ctx.run(ctx.candidate, command);
    if (result.code === 10) return fail("Preview build failed.");
    if (result.code !== 0) return fail("Preview HTML was unavailable in the verified checkout.");
    if (Buffer.byteLength(result.stdout) > MAX_PREVIEW_BYTES) return fail("Preview HTML exceeds 512 KiB.");
    const html = previewDocument(result.stdout);
    if (!html) return fail("Preview requires static HTML content.");
    return { path, artifact: ctx.artifacts.put(html, "text/html") };
  } catch {
    return fail("Preview could not be captured from the verification environment.");
  }
}
