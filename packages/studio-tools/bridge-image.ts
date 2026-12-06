import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sha256 } from "../common/canonical.ts";

export const SERVER = fileURLToPath(new URL("./devstudio-mcp.mjs", import.meta.url));
export const IMAGE_SERVER = "/opt/devstudio-mcp/devstudio-mcp.mjs";
const source = readFileSync(SERVER);
export const BRIDGE_SHA256 = sha256(source);
const sdk = "1.32.2";

/** Included in the harness recipe digest (and therefore the lock and image key). Builds take a Dockerfile on stdin. */
export const bridgeInstall = [
  `npm install --prefix /opt/devstudio-mcp --ignore-scripts --no-audit --no-fund @modelcontextprotocol/sdk@${sdk}`,
  `echo '${source.toString("base64")}' | base64 -d > ${IMAGE_SERVER} && echo '${BRIDGE_SHA256}  ${IMAGE_SERVER}' | sha256sum -c - && chmod 0555 ${IMAGE_SERVER}`,
];
