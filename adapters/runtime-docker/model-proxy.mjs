import { createServer } from "node:http";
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

/** The public listener accepts HTTPS CONNECT to exact approved domains. TLS remains end to end. */
export function createModelProxy(hostnames, { resolve = lookup, dial = connect } = {}) {
  const hosts = new Set(hostnames);
  if (!hosts.size || [...hosts].some(host => !validHost(host))) throw new Error("invalid model endpoint allowlist");
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10_000 }, (req, res) => {
    if (req.method === "GET" && req.url === "/healthz") res.writeHead(200).end("ok");
    else res.writeHead(403).end();
  });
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
