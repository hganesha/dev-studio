import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { lookup } from "node:dns/promises";
import { connect, isIPv4 } from "node:net";

const validHost = host => /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(host) && !host.includes("..");

function publicAddress(address) {
  if (!isIPv4(address)) return false;
  const [a, b, c] = address.split(".").map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    a === 100 && b >= 64 && b <= 127 || a === 169 && b === 254 ||
    a === 172 && b >= 16 && b <= 31 || a === 192 && (b === 168 || b === 0 || b === 88 && c === 99) ||
    a === 198 && (b === 18 || b === 19 || b === 51 && c === 100) || a === 203 && b === 0 && c === 113);
}

// The first TLS ClientHello must name the same endpoint as CONNECT.
function parseName(bytes) {
  if (bytes.length < 5) return undefined;
  const length = bytes.readUInt16BE(3);
  if (bytes[0] !== 22 || bytes[1] !== 3 || length < 42 || length > 16384) return null;
  if (bytes.length < length + 5) return undefined;
  if (bytes[5] !== 1 || bytes.readUIntBE(6, 3) + 4 !== length) return null;
  const data = bytes.subarray(9, length + 5);
  let index = 34;
  const skip = width => {
    if (index + width > data.length) throw new Error("short ClientHello");
    const size = data.readUIntBE(index, width);
    index += width + size;
    if (index > data.length) throw new Error("invalid ClientHello length");
  };
  try {
    skip(1); // session ID
    skip(2); // cipher suites
    skip(1); // compression methods
    if (index + 2 > data.length || index + 2 + data.readUInt16BE(index) !== data.length) return null;
    index += 2;
    let name;
    while (index + 4 <= data.length) {
      const type = data.readUInt16BE(index), size = data.readUInt16BE(index + 2);
      index += 4;
      if (index + size > data.length || type === 0xfe0d) return null; // ECH obscures the destination
      if (type === 0) {
        if (name || size < 6 || data.readUInt16BE(index) !== size - 2 || data[index + 2] !== 0 ||
            data.readUInt16BE(index + 3) !== size - 5) return null;
        name = data.subarray(index + 5, index + size).toString("latin1").toLowerCase();
        if (!validHost(name)) return null;
      }
      index += size;
    }
    return index === data.length ? name ?? null : null;
  } catch { return null; }
}

function readClientHello(client, initial, allowed) {
  return new Promise(resolve => {
    let buffer = initial;
    const close = () => finish(null);
    const timeout = setTimeout(close, 5000);
    const finish = value => {
      clearTimeout(timeout);
      client.pause();
      client.off("data", data);
      client.off("close", close);
      resolve(value);
    };
    const examine = () => {
      const name = parseName(buffer);
      if (name !== undefined) finish(name === allowed ? buffer : null);
      else client.resume();
    };
    const data = chunk => {
      if (buffer.length + chunk.length > 32_768) { finish(null); return; }
      buffer = Buffer.concat([buffer, chunk]);
      examine();
    };
    client.once("close", close);
    client.on("data", data);
    examine();
  });
}

// wave2-B2: headers a brokered request never passes on. The agent's own credentials and hop-by-hop headers are dropped.
const DROPPED = new Set(["host", "authorization", "x-api-key", "proxy-authorization", "proxy-connection", "connection", "keep-alive", "upgrade", "te", "trailer"]);

/** wave2-B2: a brokered path stays under its route: no `.`/`..` segments, no encoded dot, slash or backslash, no backslash. */
function safePath(path) {
  return !/%2e|%2f|%5c|\\/i.test(path) && !path.split("/").some(segment => segment === "." || segment === "..");
}

/** wave2-B2: checks brokered routes: an https origin on an allowlisted host, the provider's key header and a key. */
function checkBrokers(brokers, hosts) {
  for (const [id, route] of Object.entries(brokers)) {
    let origin;
    try { origin = new URL(route.origin); } catch { throw new Error("invalid brokered model route"); }
    if (!/^[a-z0-9-]{1,64}$/.test(id) || origin.protocol !== "https:" || origin.port || origin.search || origin.username || !hosts.has(origin.hostname) ||
        !["authorization", "x-api-key"].includes(route.header) || typeof route.key !== "string" || route.key.length < 4 || /[\s\0]/.test(route.key)) {
      throw new Error("invalid brokered model route");
    }
  }
}

/**
 * The public listener accepts HTTPS CONNECT to exact approved domains. TLS remains end to end.
 *
 * wave2-B2: `brokers` adds brokered routes for runtimes that can point a harness at the proxy. A plain HTTP request to
 * `/broker/<route>/<path>` goes on over HTTPS to the route's origin, on the same allowlist and address checks as CONNECT,
 * with the provider key added here, so the key stays in this process and never enters the agent's container.
 */
export function createModelProxy(hostnames, { resolve = lookup, dial = connect, brokers = {}, upstream = httpsRequest } = {}) {
  const hosts = new Set(hostnames);
  if (!hosts.size || [...hosts].some(host => !validHost(host))) throw new Error("invalid model endpoint allowlist");
  checkBrokers(brokers, hosts);
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10_000 }, (req, res) => {
    const brokered = /^\/broker\/([a-z0-9-]{1,64})(\/[^?#]*)?(\?[^#]*)?$/.exec(req.url ?? "");
    if (req.method === "GET" && req.url === "/healthz") res.writeHead(200).end("ok");
    // a path may not climb out of the route's base path: no dot segments, encoded dots or slashes, or backslashes
    else if (brokered && Object.hasOwn(brokers, brokered[1]) && (req.method === "GET" || req.method === "POST") && safePath(brokered[2] ?? "/")) {
      void forward(req, res, brokers[brokered[1]], brokered[2] ?? "/", brokered[3] ?? "");
    } else res.writeHead(403).end();
  });
  async function forward(req, res, route, path, query) {
    const origin = new URL(route.origin);
    try {
      const addresses = await resolve(origin.hostname, { family: 4, all: true });
      if (!addresses.length || !addresses.every(entry => publicAddress(entry.address))) { res.writeHead(403).end(); return; }
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !DROPPED.has(name)));
      headers.host = origin.hostname;
      headers[route.header] = route.header === "authorization" ? `Bearer ${route.key}` : route.key;
      const out = upstream({ host: addresses[0].address, servername: origin.hostname, port: 443, method: req.method, headers,
        path: origin.pathname.replace(/\/+$/, "") + path + query, timeout: 120_000 }, response => {
        res.writeHead(response.statusCode ?? 502, Object.fromEntries(Object.entries(response.headers).filter(([name]) => !DROPPED.has(name))));
        response.pipe(res);
      });
      out.on("timeout", () => out.destroy(new Error("upstream timeout")));
      out.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      req.pipe(out);
    } catch {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  }
  server.maxConnections = 128;
  server.on("connect", async (request, client, head) => {
    const host = /^([a-zA-Z0-9.-]+):443$/.exec(request.url ?? "")?.[1].toLowerCase();
    client.on("error", () => client.destroy());
    client.setTimeout(120_000, () => client.destroy());
    if (!host || !hosts.has(host)) {
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    client.pause();
    let upstream;
    try {
      const addresses = await resolve(host, { family: 4, all: true });
      // Refuse a mixed public/private answer. Dial the checked IP so DNS cannot rebind between validation and connection.
      if (!addresses.length || !addresses.every(entry => publicAddress(entry.address))) {
        client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      if (client.destroyed) return;
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      const hello = await readClientHello(client, head, host);
      if (!hello || client.destroyed) { client.destroy(); return; }
      upstream = dial({ host: addresses[0].address, port: 443 });
      const timeout = setTimeout(() => upstream.destroy(), 10_000);
      upstream.once("connect", () => {
        clearTimeout(timeout);
        if (client.destroyed) { upstream.destroy(); return; }
        upstream.write(hello);
        client.pipe(upstream).pipe(client);
        client.resume();
      });
      upstream.once("error", () => client.destroy());
      upstream.once("close", () => { clearTimeout(timeout); client.end(); });
      client.once("close", () => upstream.destroy());
    } catch {
      upstream?.destroy();
      client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    }
  });
  return server;
}
