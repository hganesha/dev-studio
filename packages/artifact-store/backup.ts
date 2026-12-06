import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkedGit } from "../common/fsutil.ts";
import { ArtifactStore } from "./cas.ts";
import type { WorkspaceObject, WorkspaceObjects } from "./workspace-objects.ts";

interface Archive {
  version: 1;
  head: string;
  bundle: WorkspaceObject;
  artifacts: WorkspaceObject[];
}

/** The offline administrator explicitly selects one verified checkout and its evidence. Only the pinned commit's history travels. */
export async function archiveWorkspace(objects: WorkspaceObjects, workspace: string, repository: string, cas: ArtifactStore, uris: string[], expiresAt: number) {
  const scratch = mkdtempSync(join(tmpdir(), "studio-archive-"));
  try {
    const path = join(scratch, "repository.bundle");
    const head = await checkedGit(repository, "rev-parse", "HEAD");
    await checkedGit(repository, "bundle", "create", path, "HEAD");
    const listed = await checkedGit(repository, "bundle", "list-heads", path, "HEAD");
    if (listed !== head + " HEAD") throw new Error("repository changed during backup");
    const bundle = await objects.save(workspace, "bundle", readFileSync(path), expiresAt);
    const artifacts = [];
    for (const uri of new Set(uris)) {
      const bytes = cas.get(uri);
      if (!bytes) throw new Error("missing artifact during backup");
      artifacts.push(await objects.save(workspace, "artifact", bytes, expiresAt));
    }
    const manifest: Archive = { version: 1, head, bundle, artifacts };
    return objects.save(workspace, "backup", Buffer.from(JSON.stringify(manifest)), expiresAt);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

async function readArchive(objects: WorkspaceObjects, workspace: string, ref: WorkspaceObject): Promise<Archive> {
  if (ref.kind !== "backup") throw new Error("expected a backup manifest");
  const data = JSON.parse((await objects.load(workspace, ref)).toString("utf8")) as Archive;
  if (data.version !== 1 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(data.head) || data.bundle?.kind !== "bundle" ||
      !Array.isArray(data.artifacts) || data.artifacts.some(artifact => artifact?.kind !== "artifact")) throw new Error("invalid backup manifest");
  return data;
}

/** Restore into a new directory only. A failed verification leaves no partial checkout at the destination. */
export async function restoreWorkspace(objects: WorkspaceObjects, workspace: string, ref: WorkspaceObject, destination: string) {
  const manifest = await readArchive(objects, workspace, ref);
  const scratch = mkdtempSync(join(dirname(destination), ".restore-"));
  try {
    const bundle = join(scratch, "source.bundle");
    const repo = join(scratch, "repo");
    writeFileSync(bundle, await objects.load(workspace, manifest.bundle), { mode: 0o600 });
    mkdirSync(repo);
    await checkedGit(repo, "init", "-q");
    await checkedGit(repo, "bundle", "verify", bundle);
    await checkedGit(repo, "fetch", "-q", bundle, "HEAD");
    if (await checkedGit(repo, "rev-parse", "FETCH_HEAD") !== manifest.head) throw new Error("restored Git head mismatch");
    await checkedGit(repo, "checkout", "-q", "--detach", manifest.head);
    await checkedGit(repo, "fsck", "--full", "--strict");
    rmSync(bundle);
    const restored = new ArtifactStore(scratch);
    for (const artifact of manifest.artifacts) restored.put(await objects.load(workspace, artifact));
    mkdirSync(destination);
    try { renameSync(scratch, destination); }
    catch (error) { rmdirSync(destination); throw error; }
    return { head: manifest.head, artifacts: manifest.artifacts.length };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
