// A deterministic Messages upstream for the production broker. The agent and SDK are unmodified.
// The Docker test runs this in its own container on an internal network with no provider access.
import { createServer, request } from "node:http";
import { once } from "node:events";
import { createModelProxy } from "./model-proxy.mjs";
const provider = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const secret = req.headers["x-api-key"];
  if (secret !== "proof-connection-key" || req.headers.authorization || raw.includes("proof-runner-key")) {
    res.writeHead(403).end();
    return;
  }
  if (!req.url.startsWith("/v1/messages")) { res.writeHead(404).end(); return; }
  const body = JSON.parse(raw);
  const transcript = JSON.stringify(body.messages);
  const main = transcript.includes("studio-denied-marker");
  const asked = id => transcript.includes('"tool_use_id":"' + id + '"');
  const bash = main && !asked("toolu_bash");
  const web = main && !bash && process.argv[2] === "native" && !asked("toolu_web");
  const studio = main && !bash && !web && process.argv[2] === "native" && !asked("toolu_studio");
  const tool = bash ? { id: "toolu_bash", name: "Bash", input: { command: "touch studio-denied-marker" } }
    : web ? { id: "toolu_web", name: "WebFetch", input: { url: "https://example.invalid", prompt: "Return the page title." } }
    : studio ? { id: "toolu_studio", name: "mcp__studio__package_get_spec", input: {} } : null;
  if (main) {
    const results = body.messages.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(c => c.type === "tool_result");
    for (const result of results) console.log("result", result.tool_use_id, result.is_error === true ? "refused" : "executed");
    console.log("signed", tool?.name ?? "finished");
  }
  const block = tool ? { type: "tool_use", ...tool } : { type: "text", text: "Parity check complete." };
  const message = { id: "msg_check", type: "message", role: "assistant", model: body.model, content: [block],
    stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 100, output_tokens: 10 } };
  if (!body.stream) { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(message)); return; }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (type, data) => res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
  send("message_start", { message: { ...message, content: [], stop_reason: null } });
  send("content_block_start", { index: 0, content_block: tool ? { ...block, input: {} } : { type: "text", text: "" } });
  send("content_block_delta", { index: 0, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } : { type: "text_delta", text: block.text } });
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: message.usage });
  send("message_stop", {});
  res.end();
}).listen(0, "127.0.0.1");
await once(provider, "listening");
const proxy = createModelProxy(["provider.test"], {
  brokers: { proof: { origin: "https://provider.test", header: "x-api-key", key: "proof-connection-key" } },
  resolve: async () => [{ address: "8.8.8.8", family: 4 }],
  upstream: (options, callback) => request({ ...options, host: "127.0.0.1", port: provider.address().port }, callback),
}).listen(process.argv[2] === "native" ? 0 : 8080, process.argv[2] === "native" ? "127.0.0.1" : "0.0.0.0");
await once(proxy, "listening");
console.log("ready", proxy.address().port);
