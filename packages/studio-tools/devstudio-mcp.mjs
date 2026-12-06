#!/usr/bin/env node
import { request } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";

const socketPath = process.env.DEVSTUDIO_TOOL_SOCKET;
const ticket = process.env.DEVSTUDIO_TOOL_TICKET;
if (!socketPath || !ticket) process.exit(1);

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
