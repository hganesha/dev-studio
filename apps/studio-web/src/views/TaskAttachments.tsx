import React, { useEffect, useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { Btn, Field } from "../ui";
import type { Repository, TaskSource } from "../../../../packages/contracts/index.ts";

export type AttachedRepository = Pick<Repository, "id" | "name" | "kind" | "path" | "readOnly" | "restricted"> & { profile?: { summary?: string } };
type BranchOptions = { branches: string[]; currentBranch?: string; folders: string[] };
type FolderList = { path: string; parent?: string; folders: { name: string; path: string }[] };

export function SourceSelection({ repository, selection, change }: {
  repository: AttachedRepository; selection: TaskSource; change: (value: TaskSource) => void;
}) {
  const [options] = useApi<BranchOptions>(repository.kind === "git"
    ? `/repositories/${repository.id}/source-options${selection.branch ? "?branch=" + encodeURIComponent(selection.branch) : ""}` : null);
  return <div className="grid g2" style={{ marginBlock: 8 }}>
    {repository.kind === "git" ? <Field label={repository.name + " source branch"}>
      <select value={selection.branch ?? ""} onChange={event => change({ branch: event.target.value || undefined })}>
        <option value="">Current branch{options?.currentBranch ? " (" + options.currentBranch + ")" : ""}</option>
        {(options?.branches ?? []).map(branch => <option key={branch}>{branch}</option>)}
      </select>
    </Field> : null}
    <Field label={repository.name + " source folder"} hint="Optional. Leave blank for the repository root.">
      <input value={selection.folder ?? ""} placeholder="packages/service" list={`folders-${repository.id}`}
        onChange={event => change({ ...selection, folder: event.target.value || undefined })} />
      <datalist id={`folders-${repository.id}`}>{options?.folders.map(folder => <option key={folder} value={folder} />)}</datalist>
    </Field>
  </div>;
}

export function LocalFolderPicker({ purpose, attach, close, projectId }: {
  purpose: "source" | "target"; attach: (repository: AttachedRepository) => void; close: () => void; /** the project a new folder joins */ projectId?: string;
}) {
  const [path, setPath] = useState("");
  const [listing, setListing] = useState<FolderList>();
  const [browseError, setBrowseError] = useState("");
  const { busy, run } = useAction();
  useEffect(() => {
    let current = true;
    void api<FolderList>("/local-folders/browse", {}).then(list => {
      if (current) { setListing(list); setPath(list.path); }
    }).catch(error => { if (current) setBrowseError(String(error.message)); });
    return () => { current = false; };
  }, []);
  const browse = (next: string) => run("Browse folders", () => api<FolderList>("/local-folders/browse", { path: next }),
    list => { setListing(list); setPath(list.path); setBrowseError(""); });
  return <div className="stack" style={{ marginBlock: 10 }}>
    <Field label="Local folder on the Studio host"><input value={path} placeholder="/path/to/project" onChange={event => setPath(event.target.value)} /></Field>
    {browseError && <span className="dim">{browseError}</span>}
    {listing && <div className="folder-list" aria-label="Local folders">
      {listing.parent && <button type="button" onClick={() => browse(listing.parent!)} disabled={!!busy}>Up to parent folder</button>}
      {listing.folders.map(folder => <button type="button" onClick={() => browse(folder.path)} disabled={!!busy} key={folder.path}>{folder.name}</button>)}
      {!listing.folders.length && <span className="dim">No subfolders.</span>}
    </div>}
    <div className="row gap wrap">
      <Btn small disabled={!path.trim() || !!busy} busy={busy === "Browse folders"} onClick={() => browse(path.trim())}>Browse path</Btn>
      <Btn small kind="primary" disabled={!path.trim() || !!busy} busy={busy === "Attach folder"}
        onClick={() => run("Attach folder", () => api<AttachedRepository>("/repositories/register", { path: path.trim(), projectId }), attach)}>
        Use as {purpose} folder
      </Btn>
      <Btn small onClick={close}>Close</Btn>
    </div>
  </div>;
}

export function TargetBranch({ repository, branch, change }: {
  repository?: AttachedRepository; branch: string; change: (value: string) => void;
}) {
  const [options] = useApi<BranchOptions>(repository?.kind === "git" ? `/repositories/${repository.id}/source-options` : null);
  return <Field label="Target branch" hint="Choose a local branch or enter a new one. Leave blank for a Studio delivery branch.">
    <input value={branch} placeholder="delivery/my-task" onChange={event => change(event.target.value)} list="target-branches" />
    <datalist id="target-branches">{options?.branches.map(value => <option key={value} value={value} />)}</datalist>
  </Field>;
}
