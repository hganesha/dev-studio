import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

const [base = ".devstudio/codex-mock", port = "38462"] = process.argv.slice(2);
const responses = JSON.parse(readFileSync(base + "-items.json", "utf8"));
let requests = 0;
const server = createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/responses") {
    res.writeHead(404).end();
    return;
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  const { input } = JSON.parse(body);
  const index = requests++;
  appendFileSync(base + "-received.jsonl", JSON.stringify({ input, headersHaveAuth: req.headers.authorization !== undefined }) + "\n");
  if (index === 0) while (!existsSync(base + "-release")) await delay(30);
  const item = responses[index];
  if (!item) { res.writeHead(400).end("unexpected model iteration"); return; }
  const id = "response-" + index;
  const sse = [
    { type: "response.created", response: { id } },
    { type: "response.output_item.done", item },
    { type: "response.completed", response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(sse.map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join(""));
}).listen(Number(port), "127.0.0.1", () => writeFileSync(base + "-ready", String(server.address().port)));
