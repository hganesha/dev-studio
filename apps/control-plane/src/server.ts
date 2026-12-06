import { DATA_DIR } from "../../../packages/common/fsutil.ts";
import { startController, supervise } from "./controller.ts";

const launch = () => startController({
  onDatabaseLoss: () => process.exit(1),
  host: process.env.DEVSTUDIO_HOST ?? "127.0.0.1", port: Number(process.env.PORT ?? 8080), dataDir: DATA_DIR,
});
async function acquire() {
  const standby = process.env.DEVSTUDIO_STANDBY === "1";
  if (standby && !process.env.DEVSTUDIO_POSTGRES_FILE) throw Error("Standby needs DEVSTUDIO_POSTGRES_FILE.");
  let waiting = false;
  for (;;) {
    try { return await launch(); }
    catch (error) {
      if (!standby || !(error instanceof Error) ||
        !["Studio PostgreSQL operation failed: busy", "This profile already has a running controller."].includes(error.message)) throw error;
      if (!waiting) console.log("Studio standby is waiting for controller ownership.");
      waiting = true;
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
  }
}
const session = await acquire();
supervise(session);
console.log(`SDLC Dev Studio control plane on ${session.origin}  (data: ${DATA_DIR})`);
