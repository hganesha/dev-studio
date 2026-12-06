import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import swaggerPath from "swagger-ui-dist/absolute-path.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const redocly = dirname(fileURLToPath(import.meta.resolve("@redocly/cli/package.json")));
const specs = [
  ["docs/openapi.yaml", "control-plane.html"],
  ["docs/model-proxy.openapi.yaml", "model-proxy.html"],
];

function redoc(...args) {
  execFileSync(process.execPath, [join(redocly, "bin/cli.js"), ...args], {
    cwd: root, stdio: "inherit", env: { ...process.env, REDOCLY_TELEMETRY: "off" },
  });
}

redoc("lint", "--extends=spec", ...specs.map(([spec]) => spec));
if (process.argv.includes("--lint")) process.exit(0);

const output = join(root, "apps/studio-web/dist/api-docs");
mkdirSync(output, { recursive: true });
cpSync(join(root, "apps/studio-web/api-docs"), output, { recursive: true });
for (const [spec, page] of specs) {
  copyFileSync(join(root, spec), join(output, basename(spec)));
  const target = join(output, page);
  redoc("build-docs", spec, "--inlineBundle", "-o", target);
  // Redoc embeds its scripts but still requests its logo from a CDN. Keep private controllers offline.
  const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; worker-src blob:; connect-src 'self' blob:">`;
  const credit = '<svg xmlns="http://www.w3.org/2000/svg" width="56" height="18"><text x="2" y="14" fill="#62717c" font-family="sans-serif" font-size="13">Redocly</text></svg>';
  const html = readFileSync(target, "utf8")
    .replace("<head>", "<head>\n  " + csp)
    .replaceAll(/https:\/\/cdn\.redoc\.ly\/redoc\/logo-mini(?:-full)?\.svg/g, "data:image/svg+xml;base64," + Buffer.from(credit).toString("base64"));
  writeFileSync(target, html);
}

for (const name of ["swagger-ui.css", "swagger-ui-bundle.js", "swagger-ui-bundle.js.LICENSE.txt", "LICENSE", "NOTICE"]) {
  copyFileSync(join(swaggerPath(), name), join(output, name));
}
for (const name of ["LICENSE", "THIRD_PARTY_NOTICES"]) {
  copyFileSync(join(redocly, name), join(output, "REDOCLY_" + name));
}
