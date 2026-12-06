import { readFileSync } from "node:fs";
import type { OperationalState } from "./store.ts";
import type { Initiative } from "../contracts/index.ts";
import { EXEC_TERMINAL } from "../workflow-runtime/state-machines.ts";

/** Enforce capacity at reservation, including retries. A zero limit drains a workspace. */
export function workspaceAdmission(file: string, state: OperationalState, workspaceOf: (task: Initiative) => string) {
  const limits = JSON.parse(readFileSync(file, "utf8"));
  if (!limits || typeof limits !== "object" || Array.isArray(limits) || !Object.hasOwn(limits, "*") ||
      !Object.entries(limits).every(([id, value]) => (id === "*" || /^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) &&
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) {
    throw Error("Workspace limits need a * default and nonnegative integer limits.");
  }
  return (initiativeId: string) => {
    const workspace = workspaceOf(state.initiatives[initiativeId]);
    const limit = Object.hasOwn(limits, workspace) ? limits[workspace] : limits["*"];
    const used = Object.values(state.executions).filter(ex => !EXEC_TERMINAL.includes(ex.state) &&
      workspaceOf(state.initiatives[ex.initiativeId]) === workspace).length;
    if (used >= limit) throw Error("Studio workspace has reached its concurrent execution limit (" + limit + ").");
  };
}

/** A dedicated installation has one execution budget across all workspaces, including retries. */
export function tenantAdmission(limit: number, state: OperationalState) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw Error("Invalid tenant execution limit");
  return () => {
    const active = Object.values(state.executions).filter(ex => !EXEC_TERMINAL.includes(ex.state));
    if (active.length >= limit) throw Error("Tenant concurrent execution limit reached (" + limit + ").");
  };
}
