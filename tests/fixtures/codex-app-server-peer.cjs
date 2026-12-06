// A scripted Codex App Server standing in for the `codex` executable, so the engine's approval path can be tested with no
// Codex install or model. It answers `--version` and `app-server --help`, and on `app-server` it opens one thread and turn,
// asks for one command approval, writes the decision it received to notes.txt, and completes the turn.
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { createInterface } = require("node:readline");

const args = process.argv.slice(2);
if (args[0] === "--version") { process.stdout.write("codex-cli 0.180.0\n"); process.exit(0); }
if (args[0] !== "app-server") process.exit(2);
if (args.includes("--help")) { process.stdout.write("Usage: codex app-server\n"); process.exit(0); }

const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const threadId = "thread-1", turnId = "turn-1", approvalId = 900;
let cwd = process.cwd();
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params, result } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { userAgent: "scripted-codex" } });
  else if (method === "thread/start") { cwd = params.cwd ?? cwd; send({ id, result: { thread: { id: threadId } } }); }
  else if (method === "turn/start") {
    send({ id, result: { turn: { id: turnId } } });
    send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
    send({ id: approvalId, method: "item/commandExecution/requestApproval",
      params: { threadId, turnId, itemId: "cmd-1", command: "touch approved.txt", cwd, reason: "create the approved file" } });
  } else if (method === "turn/interrupt") {
    send({ id, result: {} });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "interrupted" } } });
  } else if (id === approvalId && result) {
    writeFileSync(join(cwd, "notes.txt"), `decision: ${result.decision}\n`);
    send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "msg-1", text: `The command was ${result.decision === "accept" ? "approved" : "declined"}; carrying on.` } } });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
  } else if (id !== undefined && method) send({ id, result: {} });
}).on("close", () => process.exit(0));
