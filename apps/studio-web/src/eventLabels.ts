/** Plain-language names for the event types the server records, for the event ledger and the raw timeline. */
const LABELS: Record<string, string> = {
  "repository.registered": "Repository added",
  "repository.snapshot.created": "Repository snapshot taken",
  "repository.dependencies.discovered": "Repository dependencies found",
  "repository.knowledge.compiled": "Repository knowledge pack built",
  "plan.created": "Plan created",
  "plan.revised": "Plan revised",
  "plan.approved": "Plan approved",
  "plan.package.publishing": "Package publishing set up",
  "plan.package.complexity": "Step model tier changed",
  "settings.model_tiers.updated": "Model tiers changed",
  "contract.approved": "Contract approved",
  "environment.requirements.extracted": "Workspace needs worked out",
  "environment.compiled": "Workspace recipe prepared",
  "environment.resolved": "Workspace tools chosen",
  "environment.image.cache_hit": "Reused a saved workspace image",
  "environment.image.built": "Workspace image built",
  "environment.provisioned": "Workspace prepared",
  "environment.hydrated": "Code copied into the workspace",
  "environment.verified": "Workspace checked",
  "environment.lease.acquired": "Workspace reserved",
  "environment.expansion.requested": "Agent asked for another tool",
  "environment.expansion.denied": "Requested tool refused",
  "environment.expansion.failed": "Requested tool could not be added",
  "environment.revised": "Tool added to the workspace",
  "environment.released": "Workspace released",
  "policy.network.consent": "Network access allowed",
  "runner.registered": "Runner connected",
  "runner.heartbeat": "Runner checked in",
  "runner.draining": "Runner finishing its work",
  "runner.offline": "Runner went offline",
  "agent.execution.started": "Agent started",
  "agent.tool.started": "Agent started a step",
  "agent.tool.completed": "Agent finished a step",
  "agent.approval.requested": "Agent asked for permission",
  "agent.user_input.requested": "Agent asked a question",
  "agent.interaction.resolved": "Agent's request settled",
  "agent.interaction.responded": "You answered",
  "agent.execution.interrupted": "Agent interrupted",
  "agent.checkpoint.created": "Progress saved",
  "agent.execution.completed": "Agent finished",
  "agent.message": "Agent message",
  "agent.steering.submitted": "You gave the agent an instruction",
  "verification.completed": "Checks run",
  "change.scope.violation": "Changed files outside its area",
  "integration.conflict.detected": "Changes conflict",
  "integration.completed": "Changes combined",
  "delivery.pr.created": "Pull request opened",
  "delivery.ci.completed": "Pull request checks finished",
  "delivery.merged": "Pull request merged",
  "delivery.local_commit.created": "Committed locally",
  "delivery.patch.created": "Patch file created",
  "delivery.findings.created": "Review report delivered",
  "delivery.group.published": "Delivered to all repositories",
  "delivery.group.rolled_back": "Delivery taken back",
  "delivery.group.failed": "Delivery failed",
  "control-plane.operation": "Studio action",
  "prompt.revision.saved": "Prompt revision saved",
  "prompt.activated": "Prompt revision activated",
  "prompt.variant.named": "Prompt variant named",
};

/** Event types with a written label (the rest fall back to a readable form of the type). */
export const LABELLED_EVENT_TYPES = Object.keys(LABELS);

/** A plain-language name for an event type; unknown types become words ("foo.bar_baz" → "Foo bar baz"). */
export function eventLabel(type: string): string {
  const known = LABELS[type];
  if (known) return known;
  const words = String(type ?? "").split(/[._-]+/).filter(Boolean).join(" ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : "Event";
}
