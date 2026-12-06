import type { ToolConnection } from "../contracts/index.ts";
import type { OperationalState } from "../persistence/store.ts";
import { deliveryCi, pullRequestDeliveries } from "./ci-model.ts";
import { redact } from "./redact.ts";

/**
 * wave3-B2: the GitHub CI connector behind the `ci.get_results` Studio tool (docs/core-mcp-plan.md "Managed connectors").
 * It serves only what Studio already keeps: the sanitized CI evidence the GitHub App reported for the attempt's own pull
 * request, at that pull request's current head. It makes no request to GitHub, mints no token and accepts no resource the
 * agent names unless it is that same repository, pull request and head.
 */
export interface CiSelector { repository?: string; pullRequest?: number; headSha?: string }
export type ConnectorRead = { ok: true; result: Record<string, unknown> } | { ok: false; reason: string };

export function readCiEvidence(state: OperationalState, connection: ToolConnection, executionId: string, selector: CiSelector,
    known: string[] = []): ConnectorRead {
  const refuse = (reason: string): ConnectorRead => ({ ok: false, reason });
  const ex = state.executions[executionId];
  const plan = ex && state.plans[ex.planId];
  const wp = plan?.packages.find(w => w.metadata.id === ex.workPackageId);
  if (!ex || !wp) return refuse("the attempt is no longer known");
  const app = state.githubApps[connection.sourceId];
  if (!app || app.state !== "active") return refuse("consent revoked: the GitHub App this connection reads through was disconnected");
  if (`https://${app.host}` !== connection.origin) return refuse("the GitHub App's host no longer matches the connection's verified origin");
  // the step's own repositories that this connection may read, as bound in the connection's Studio workspace
  const bindings = wp.spec.repositories.flatMap(r => Object.values(state.repositoryBindings).filter(b => b.repositoryId === r.id &&
    b.connectionId === app.id && b.studioWorkspaceId === connection.studioWorkspaceId && connection.resourceIds.includes(b.id)));
  const wanted = selector.repository?.toLowerCase();
  const chosen = wanted ? bindings.filter(b => `${b.owner}/${b.name}`.toLowerCase() === wanted) : bindings;
  if (wanted && !chosen.length) return refuse("another repository: this step may read CI only for its own repository");
  if (!chosen.length) return refuse("this step's repository is not one the connection may read");
  for (const binding of chosen) {
    const installation = state.githubInstallations[`${binding.connectionId}:${binding.installationId}`];
    if (!installation || installation.state !== "active") {
      return refuse(`consent revoked: the GitHub App installation is ${installation?.state === "removed" ? "removed" : "suspended"}`);
    }
    if (binding.state !== "bound") return refuse(`the repository ${binding.owner}/${binding.name} is no longer bound in Studio`);
  }
  // the attempt's own pull request: the task's delivered draft for that repository, through this App binding
  const deliveries = pullRequestDeliveries(state, ex.initiativeId)
    .filter(d => d.pullRequest?.via === "app" && chosen.some(b => b.id === d.pullRequest!.bindingId));
  const own = deliveries[0];
  if (!own) return refuse("this step has no pull request yet");
  const binding = chosen.find(b => b.id === own.pullRequest!.bindingId)!;
  if (selector.pullRequest !== undefined && selector.pullRequest !== own.pullRequest!.number) {
    return refuse("another pull request: this step may read CI only for its own pull request");
  }
  const ci = deliveryCi(state, own);
  if (!ci.source.tracked) return refuse(ci.source.note);
  if (ci.pull && ci.pull.state !== "open") return refuse(`the pull request is ${ci.pull.state}`);
  if (!ci.head) return refuse("the pull request has no head Studio has seen yet");
  if (selector.headSha !== undefined && selector.headSha !== ci.head) return refuse("another head: CI is served only for the pull request's current head");
  const s = ci.summary;
  const text = (value: string, max = 200) => redact(value, known, max);
  return { ok: true, result: {
    repository: `${binding.owner}/${binding.name}`, pullRequest: own.pullRequest!.number!, headSha: ci.head,
    state: s.state, total: s.total, failing: s.failing.map(n => text(n)), waitingOn: s.waitingOn.map(n => text(n)),
    checks: s.checks.map(c => ({ name: text(c.name), ...(c.producer && { producer: text(c.producer, 100) }), state: c.state,
      ...(c.url && { url: text(c.url, 500) }), ...(c.excerpt && { excerpt: text(c.excerpt, 1500) }) })),
    reviews: { approved: s.reviews.approved.length, changesRequested: s.reviews.changesRequested.length },
    connection: { id: connection.id, origin: connection.origin },
  } };
}
