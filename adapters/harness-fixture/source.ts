import { readFileSync } from "node:fs";

/** Docker receives the fixture as source, without a checkout of the controller's modules. */
export function fixtureSource(script: string) {
  return readFileSync(script, "utf8").replace('import { callStudioTools } from "./mcp-client.mjs";',
    () => readFileSync(new URL("./mcp-client.mjs", import.meta.url), "utf8"));
}
