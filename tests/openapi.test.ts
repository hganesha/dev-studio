import { DATA } from "./helpers.ts";
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { Configuration } from "openid-client";
import { installSignIn } from "../apps/control-plane/src/hosted-sign-in.ts";
import { Ajv2020 } from "ajv/dist/2020.js";
import { parse } from "yaml";
import { startController } from "../apps/control-plane/src/controller.ts";
import { WEBHOOK_PATH } from "../apps/control-plane/src/github-webhook-ingress.ts";

const spec = parse(readFileSync(new URL("../docs/openapi.yaml", import.meta.url), "utf8"));

test("OpenAPI describes the registered controller operations and their live response envelopes", async t => {
  const routes = new Set<string>();
  const initialization = channel("fastify.initialization");
  const recordRoutes = (message: unknown) => {
    const { fastify } = message as { fastify: FastifyInstance };
    fastify.addHook("onRoute", route => {
      if (!route.url.startsWith("/api/") && !route.url.startsWith("/auth/")) return;
      const path = route.url.replace(/:(\w+)/g, "{$1}");
      for (const method of [route.method].flat()) {
        if (method !== "HEAD") routes.add(method + " " + path);
      }
    });
  };
  initialization.subscribe(recordRoutes);
  const session = await startController({ host: "127.0.0.1", port: 0, dataDir: DATA })
    .finally(() => initialization.unsubscribe(recordRoutes));
  t.after(() => session.shutdown?.());

  // Hosted sign-in routes are registered only when a provider is configured.
  const hosted = Fastify();
  recordRoutes({ fastify: hosted });
  installSignIn(hosted, { credentials: [], origin: "https://studio.test" }, new Configuration({ issuer: "https://id.test" }, "studio"));
  await hosted.close();

  // The raw HTTP webhook ingress runs before Fastify.
  routes.add("POST " + WEBHOOK_PATH);
  const documented = new Set<string>();
  const operationIds = new Set<string>();
  const ajv = new Ajv2020({ strict: false, validateFormats: false });

  for (const path of Object.keys(spec.paths)) {
    const item = spec.paths[path];
    const placeholders = Array.from(path.matchAll(/\{(\w+)\}/g), match => match[1]).sort();
    for (const method of Object.keys(item)) {
      if (method === "parameters") continue;
      const operation = item[method];
      documented.add(method.toUpperCase() + " " + path);
      assert.ok(operation.operationId && !operationIds.has(operation.operationId), path);
      operationIds.add(operation.operationId);
      const params = [...(item.parameters ?? []), ...(operation.parameters ?? [])];
      const required = params.filter(p => p.in === "path" && p.required).map(p => p.name).sort();
      assert.deepEqual(required, placeholders, path);
    }
  }
  assert.deepEqual(documented, routes);

  async function check(path: string, method: string, status: number, body?: object) {
    const operation = spec.paths[path][method.toLowerCase()];
    if (body) {
      const schema = operation.requestBody.content["application/json"].schema;
      const validate = ajv.compile({ ...schema, components: spec.components });
      assert.ok(validate(body), ajv.errorsText(validate.errors));
    }
    const response = await fetch(session.origin + path, {
      method,
      ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    assert.equal(response.status, status, method + " " + path);
    const descriptor = operation.responses[status];
    const content = descriptor.$ref ? spec.components.responses[descriptor.$ref.split("/").pop()].content : descriptor.content;
    const media = response.headers.get("content-type")?.split(";")[0] ?? "";
    assert.ok(content[media], media);
    const validate = ajv.compile({ ...content[media].schema, components: spec.components });
    assert.ok(validate(await response.json()), ajv.errorsText(validate.errors));
  }
  await check("/api/startup", "GET", 200);
  await check("/api/runner-credentials", "GET", 200);
  await check("/api/harness-integrations", "GET", 200);
  await check("/api/studio-workspaces", "POST", 201, { id: "contract", name: "Contract" });
  await check("/api/studio-workspaces", "POST", 409, { id: "contract", name: "Contract" });
  await check(WEBHOOK_PATH, "POST", 400, {});
});
