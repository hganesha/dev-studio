#!/usr/bin/env node
import { createServer, request } from "node:http";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";

// A private listener inside the container. Its sole upstream is this process's inherited
// docker-exec pipe. The controller authenticates every frame, even if the listener is bypassed.
async function serveContainer() {
  const frames = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Map();
  let dir, sequence = 0;
  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 2048 }, async (req, res) => {
    if (req.method !== "POST" || req.url !== "/mcp") return res.writeHead(404).end();
    const parts = [];
    let size = 0;
    try {
      for await (const part of req) {
        size += part.length;
        if (size > 17 * 1024) return res.writeHead(413).end();
        parts.push(part);
      }
      const id = ++sequence;
      const message = JSON.parse(Buffer.concat(parts).toString("utf8"));
      pending.set(id, res);
      res.once("close", () => pending.delete(id));
      process.stdout.write(JSON.stringify({ id, authorization: req.headers.authorization, message }) + "\n");
    } catch { res.writeHead(400).end(); }
  });
  server.maxConnections = 16;
  server.setTimeout(5000, socket => socket.destroy());
  try {
    for await (const line of frames) {
      const frame = JSON.parse(line);
      if (!dir) {
        mkdirSync(frame.dir, { mode: 0o700 });
        dir = frame.dir;
        const socketPath = dir + "/broker.sock";
        await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
        chmodSync(socketPath, 0o600);
        const file = { mode: 0o600, flag: "wx" };
        writeFileSync(dir + "/channel.json", JSON.stringify({ ticket: frame.ticket, socketPath }), file);
        writeFileSync(dir + "/mcp.json", JSON.stringify({ mcpServers: { studio: frame.config } }), file);
        process.stdout.write('{"ready":true}\n');
      } else {
        pending.get(frame.id)?.writeHead(frame.status, { "content-type": "application/json", connection: "close" })
          .end(JSON.stringify(frame.body));
      }
    }
  } finally {
    server.closeAllConnections();
    server.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--relay") {
  try { await serveContainer(); } catch { process.exitCode = 1; }
} else {
  let channel;
  try {
    channel = process.argv[2] ? JSON.parse(readFileSync(process.argv[2], "utf8")) :
      { socketPath: process.env.DEVSTUDIO_TOOL_SOCKET, ticket: process.env.DEVSTUDIO_TOOL_TICKET };
  } catch { process.exit(1); }
  if (!channel.socketPath || !channel.ticket) process.exit(1);
  await serveMcp(channel);
}

async function serveMcp({ socketPath, ticket }) {

  function relay(message) {
    return new Promise((resolve, reject) => {
      const failed = () => reject(new McpError(ErrorCode.InternalError, "Studio tool channel unavailable"));
      const req = request({ socketPath, path: "/mcp", method: "POST", agent: false,
        headers: { authorization: "Bearer " + ticket, "content-type": "application/json" } }, res => {
        const parts = [];
        let size = 0;
        res.on("data", part => {
          size += part.length;
          if (size > 256 * 1024) req.destroy(new Error("response exceeds limit"));
          else parts.push(part);
        });
        res.on("error", failed);
        res.on("end", () => {
          if (res.statusCode !== 200) return failed();
          try { resolve(JSON.parse(Buffer.concat(parts).toString("utf8"))); } catch { failed(); }
        });
      });
      req.on("error", failed);
      req.setTimeout(5000, () => req.destroy(new Error("deadline exceeded")));
      req.end(JSON.stringify(message));
    });
  }

  const server = new Server({ name: "devstudio-mcp", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => relay({ op: "list" }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => relay({ op: "call", name: params.name, args: params.arguments ?? {} }));
  await server.connect(new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 16 * 1024 }));
}
