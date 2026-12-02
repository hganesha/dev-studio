import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// isolate every test file in its own data directory BEFORE platform modules load
process.env.DEVSTUDIO_DATA = mkdtempSync(join(tmpdir(), "devstudio-test-"));
export const DATA = process.env.DEVSTUDIO_DATA;
export const waitFor = async (fn: () => boolean, ms = 60_000, step = 200) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error("timeout waiting for condition"); await new Promise((r) => setTimeout(r, step)); } };
