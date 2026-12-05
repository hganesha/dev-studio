import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { openProfile, type DesktopProfile } from "../../../packages/desktop-host/startup.ts";

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    "data-dir": { type: "string" }, port: { type: "string" }, origin: { type: "string" },
  } });
  const [mode] = positionals;
  let profile: DesktopProfile;
  if (positionals.length === 1 && mode === "hosted" && values.origin && !values["data-dir"] && values.port === undefined) {
    profile = { mode, origin: values.origin };
  } else if (positionals.length === 1 && mode === "local" && values["data-dir"] && values.origin === undefined) {
    profile = { mode, dataDir: resolve(values["data-dir"]), port: Number(values.port ?? 8080) };
  } else {
    throw new Error("Use local --data-dir <directory> [--port <number>] or hosted --origin <Studio origin>.");
  }
  const session = await openProfile(profile, {
    async startOrAttach(local) {
      const { startController, supervise } = await import("./controller.ts");
      const session = await startController({ host: "127.0.0.1", port: local.port ?? 8080, dataDir: local.dataDir, desktop: true });
      supervise(session);
      return session;
    },
  });
  console.log(JSON.stringify(session));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
