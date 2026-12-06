import { DATA } from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { startController } from "../apps/control-plane/src/controller.ts";

const built = existsSync(new URL("../apps/studio-web/dist/api-docs/index.html", import.meta.url));

test("built API docs serve the source contracts and follow the controller's access rules", async t => {
  if (!built) return t.skip("Build the API documentation first with npm run docs:api");
  const authFile = join(DATA, "auth.json");
  const viewer = "viewer".repeat(8), runner = "runner".repeat(8);
  writeFileSync(authFile, JSON.stringify([
    { id: "viewer", role: "viewer", token: viewer },
    { id: "worker", role: "runner", token: runner, runnerId: "worker" },
  ]));
  const previous = process.env.DEVSTUDIO_AUTH_FILE;
  t.after(() => {
    if (previous === undefined) delete process.env.DEVSTUDIO_AUTH_FILE;
    else process.env.DEVSTUDIO_AUTH_FILE = previous;
  });
  process.env.DEVSTUDIO_AUTH_FILE = authFile;
  const session = await startController({ host: "127.0.0.1", port: 0, dataDir: DATA });
  t.after(() => session.shutdown?.());
  const get = (path: string, token?: string) => fetch(session.origin + "/api-docs" + path, {
    headers: token ? { authorization: "Bearer " + token } : {},
  });
  for (const path of ["", "/", "/openapi.yaml", "/swagger.html", "/model-proxy.html"]) {
    assert.equal((await get(path)).status, 401, path);
  }
  assert.equal((await get("/openapi.yaml", runner)).status, 403);
  const index = await get("", viewer);
  assert.equal(index.status, 200);
  assert.match(index.headers.get("cache-control") ?? "", /no-store/);
  const html = await index.text();
  for (const name of ["openapi.yaml", "model-proxy.openapi.yaml"]) {
    assert.ok(html.includes('/api-docs/' + name));
    const response = await get("/" + name, viewer);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), readFileSync(new URL("../docs/" + name, import.meta.url), "utf8"));
  }
  for (const name of ["control-plane.html", "model-proxy.html", "swagger.html", "swagger.js", "swagger-ui-bundle.js", "swagger-ui.css", "docs.css"]) {
    const response = await get("/" + name, viewer);
    assert.equal(response.status, 200, name);
    const body = await response.text();
    assert.ok(body.length > 100, name);
    if (name.endsWith(".html")) {
      assert.ok(html.includes("/api-docs/" + name));
      assert.doesNotMatch(body, /<script[^>]*\bsrc=["']https?:/i);
    }
  }
  assert.equal((await get("/missing.html", viewer)).status, 404);
});
