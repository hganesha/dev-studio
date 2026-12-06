import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { CloudStore } from "../packages/persistence/cloud-store.ts";
import { DATA_DIR } from "../packages/common/fsutil.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { WorkspaceObjects } from "../packages/artifact-store/workspace-objects.ts";
import { archiveWorkspace, restoreWorkspace } from "../packages/artifact-store/backup.ts";

const [action, workspace, file, path, ...uris] = process.argv.slice(2);
if (!workspace || !file || !path || !["create", "restore"].includes(action)) {
  throw new Error("Usage: workspace-archive.ts create|restore workspace-id manifest-file checkout-or-destination [artifact-uri ...]");
}
const objects = new WorkspaceObjects(DATA_DIR, Date.now, CloudStore.fromEnvironment());
if (action === "create") {
  const days = Number(process.env.DEVSTUDIO_ARCHIVE_DAYS ?? 30);
  if (!Number.isSafeInteger(days) || days < 1 || days > 3650) throw new Error("Choose a retention period of 1–3650 days");
  const ref = await archiveWorkspace(objects, workspace, resolve(path), new ArtifactStore(DATA_DIR), uris, Date.now() + days * 86400_000);
  writeFileSync(file, JSON.stringify(ref) + "\n", { flag: "wx", mode: 0o600 });
  console.log("Archive manifest saved. Retain a copy alongside the workspace object directory.");
} else {
  const ref = JSON.parse(readFileSync(file, "utf8"));
  console.log(await restoreWorkspace(objects, workspace, ref, resolve(path)));
}
