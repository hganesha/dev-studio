// Linux half of the Windows launcher. Only the owning WSL pipe can request shutdown.
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { startController, supervise } from "../control-plane/src/controller.ts";

async function main() {
  const [dataDir, port] = process.argv.slice(2);
  const session = await startController({ host: "127.0.0.1", port: Number(port), dataDir, desktop: true });
  supervise(session);
  console.log(JSON.stringify(session));
  if (!session.shutdown) return;
  for await (const command of createInterface({ input: process.stdin })) {
    if (command !== "shutdown") continue;
    try { await session.shutdown(); console.log('{"state":"stopped"}'); return; }
    catch { console.log('{"state":"busy"}'); }
  }
  // Closing the Windows process drops stdin. Release after in-flight work completes.
  for (;;) {
    try { await session.shutdown(); return; }
    catch { await delay(1000); }
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
