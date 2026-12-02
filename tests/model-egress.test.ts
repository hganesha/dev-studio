import { DATA } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { createServer as createHttpsServer } from "node:https";
import { connect } from "node:net";
import { once } from "node:events";
import { mkdirSync, readFileSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { run } from "../packages/common/fsutil.ts";
import { DockerRuntimeAdapter } from "../adapters/runtime-docker/index.ts";
import { runtimeCommand } from "../packages/verification-engine/runtime.ts";
import type { PhysicalRuntimePlan, RuntimeHandle } from "../packages/contracts/index.ts";

test("allowlisted HTTPS CONNECT carries a synthetic model request without exposing TLS or allowing other destinations", async () => {
  const cert = join(DATA, "cert.pem"), key = join(DATA, "key.pem");
  const setup = await run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj",
    "/CN=provider.test", "-addext", "subjectAltName=DNS:provider.test", "-keyout", key, "-out", cert]);
  assert.equal(setup.code, 0, setup.stderr);
  const upstream = createHttpsServer({ cert: readFileSync(cert), key: readFileSync(key) }, (request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", data => { raw += data; });
    request.on("end", () => {
      const valid = request.url === "/v1/responses" && request.method === "POST" && raw === '{"input":"synthetic"}' && !request.headers.authorization;
      response.writeHead(valid ? 200 : 400, { "content-type": "application/json" }).end(JSON.stringify({ output_text: "mock response" }));
    });
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const modelProxy = await import(new URL("../adapters/runtime-docker/model-proxy.mjs", import.meta.url).href);
  const upstreamPort = (upstream.address() as { port: number }).port;
  const proxy = modelProxy.createModelProxy(["provider.test", "private.test"], {
    resolve: async (host: string) => [{ address: host === "private.test" ? "127.0.0.1" : "8.8.8.8", family: 4 }],
    dial: () => connect({ host: "127.0.0.1", port: upstreamPort }),
  }).listen(0, "127.0.0.1");
  await once(proxy, "listening");
  try {
    const path = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const call = (host: string) => run("curl", ["-q", "-fsS", "--noproxy", "", "--max-time", "5", "--proxy", path,
      "--cacert", cert, "-H", "Content-Type: application/json", "--data", '{"input":"synthetic"}', `https://${host}/v1/responses`]);
    const ok = await call("provider.test");
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).output_text, "mock response");
    for (const domain of ["other.test", "private.test"]) assert.match((await call(domain)).stderr, /403/);
  } finally {
    await Promise.all([new Promise<void>(resolve => proxy.close(resolve)), new Promise<void>(resolve => upstream.close(() => resolve()))]);
  }
});

test("the isolated Docker agent reaches the real OpenAI TLS endpoint without credentials and blocks bypass", {
  skip: process.env.DEVSTUDIO_TEST_MODEL_EGRESS !== "1", timeout: 180_000,
}, async () => {
  const dir = join(DATA, "workspace");
  mkdirSync(dir);
  const imageKey = "sha256:" + randomUUID().replaceAll("-", "");
  const tag = "devstudio/env:" + imageKey.slice(7, 19);
  const adapter = new DockerRuntimeAdapter(new ArtifactStore(DATA));
  const plan: PhysicalRuntimePlan = {
    id: "model-proof", runtime: "docker", runnerId: "local-docker", poolId: "local", imageKey, dependencyCacheKey: "-", environmentDigest: "model-proof",
    cacheStatus: "miss", reuseStrategy: "component-composition", candidates: [], estimatedProvisioningSeconds: 1,
    resources: { cpu: 1, memoryGB: 1, diskGB: 5, profile: "standard-implementation" },
    artifacts: [{ kind: "dockerfile", name: "Dockerfile", content: "FROM node:22-alpine AS certificates\nFROM postgres:16.6\nCOPY --from=certificates /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt\nENTRYPOINT []\n" }],
    modelHosts: ["api.openai.com"],
  };
  let runtime: RuntimeHandle | undefined;
  try {
    runtime = await adapter.provision(plan, dir, { modelAccess: true });
    const rid = runtime.runtimeId;
    await adapter.enforce(runtime, { network: "approved-model-endpoints", allowPaths: [dir], denyPaths: [], privileged: false, cpu: 1, memoryGB: 1 });
    assert.equal((await run("docker", ["inspect", "--format", "{{len .NetworkSettings.Networks}}", rid])).stdout.trim(), "1");
    const proxyAuthority = '"$' + '{HTTPS_PROXY#http://}"';
    const response = await runtimeCommand(runtime, `printf 'GET /v1/models HTTP/1.1\\r\\nHost: api.openai.com\\r\\nConnection: close\\r\\n\\r\\n' |
      openssl s_client -CAfile /etc/ssl/certs/ca-certificates.crt -quiet -verify_return_error -verify_hostname api.openai.com -servername api.openai.com -proxy ${proxyAuthority} -connect api.openai.com:443`, 15_000);
    assert.match(response.stdout, /^HTTP\/1\.[01] 401\b/, response.stderr);
    const denied = await runtimeCommand(runtime, `openssl s_client -proxy ${proxyAuthority} -connect example.net:443 </dev/null`, 5_000);
    assert.notEqual(denied.code, 0);
    assert.match(denied.stderr, /403/);
    const wrongSni = await runtimeCommand(runtime, `openssl s_client -proxy ${proxyAuthority} -servername wrong.test -connect api.openai.com:443 </dev/null`, 5_000);
    assert.notEqual(wrongSni.code, 0);
    const direct = await runtimeCommand(runtime, "openssl s_client -connect api.openai.com:443 </dev/null", 2_000);
    assert.notEqual(direct.code, 0);
    const localCertificates = join(DATA, "container-fixture");
    mkdirSync(localCertificates);
    {
      const cert = join(localCertificates, "cert.pem"), key = join(localCertificates, "key.pem");
      const pair = await run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj",
        "/CN=provider.test", "-addext", "subjectAltName=DNS:provider.test", "-keyout", key, "-out", cert]);
      assert.equal(pair.code, 0, pair.stderr);
      copyFileSync(cert, join(dir, ".devstudio", "mock-ca.pem"));
    }
    const uplink = `devstudio-${rid}-egress`, privateNetwork = `devstudio-${rid}`;
    const mockName = `${rid}-synthetic-model`, mockProxy = `${rid}-synthetic-proxy`;
    const mockServer = [
      'const https = require("node:https"); const fs = require("node:fs");',
      'https.createServer({ key: fs.readFileSync("/fixture/key.pem"), cert: fs.readFileSync("/fixture/cert.pem") }, (req, res) => {',
      'let body = ""; req.on("data", c => body += c); req.on("end", () => {',
      'const valid = req.method === "POST" && req.url === "/v1/responses" && body === JSON.stringify({input:"synthetic"}) && !req.headers.authorization;',
      'res.writeHead(valid ? 200 : 400, { "content-type": "application/json", connection: "close" });',
      'res.end(JSON.stringify({ output_text: "mock response in Docker" }));',
      '}); }).listen(8443, "0.0.0.0");',
    ].join("\n");
    const started = await run("docker", ["run", "-d", "--name", mockName, "--network", uplink,
      "--label", `org.devstudio.runtime=${rid}`, "--mount", `type=bind,source=${localCertificates},target=/fixture,readonly`,
      "node:22-alpine", "node", "-e", mockServer]);
    assert.equal(started.code, 0, started.stderr);
    const proxyScript = readFileSync(new URL("../adapters/runtime-docker/model-proxy.mjs", import.meta.url), "utf8") +
      `\ncreateModelProxy(["provider.test"], {
        resolve: async () => [{ address: "8.8.8.8", family: 4 }],
        dial: () => connect({ host: ${JSON.stringify(mockName)}, port: 8443 }),
      }).listen(8080, "0.0.0.0");`;
    const proxyStarted = await run("docker", ["run", "-d", "--name", mockProxy, "--network", uplink,
      "--label", `org.devstudio.runtime=${rid}`, "node:22-alpine", "node", "--input-type=module", "-e", proxyScript]);
    assert.equal(proxyStarted.code, 0, proxyStarted.stderr);
    const attach = await run("docker", ["network", "connect", privateNetwork, mockProxy]);
    assert.equal(attach.code, 0, attach.stderr);
    const payload = '{"input":"synthetic"}';
    const mock = await runtimeCommand(runtime, `printf 'POST /v1/responses HTTP/1.1\\r\\nHost: provider.test\\r\\nContent-Type: application/json\\r\\nContent-Length: ${Buffer.byteLength(payload)}\\r\\nConnection: close\\r\\n\\r\\n%s' '${payload}' |
      openssl s_client -CAfile /workspace/.devstudio/mock-ca.pem -quiet -verify_return_error -verify_hostname provider.test -servername provider.test -proxy ${mockProxy}:8080 -connect provider.test:443`, 15_000);
    assert.match(mock.stdout, /"output_text":"mock response in Docker"/, mock.stderr);

  } finally {
    if (runtime) await adapter.release(runtime);
    await run("docker", ["image", "rm", tag]);
  }
});
