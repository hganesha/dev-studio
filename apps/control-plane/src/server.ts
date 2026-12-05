import { DATA_DIR } from "../../../packages/common/fsutil.ts";
import { startController, supervise } from "./controller.ts";

const session = await startController({
  host: process.env.DEVSTUDIO_HOST ?? "127.0.0.1", port: Number(process.env.PORT ?? 8080), dataDir: DATA_DIR,
});
supervise(session);
console.log(`SDLC Dev Studio control plane on ${session.origin}  (data: ${DATA_DIR})`);
