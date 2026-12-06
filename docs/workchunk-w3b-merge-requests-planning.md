# Workchunk wave 3 B: governed merge, request tools and API planning

Wave 3 · Branch `claude/wave3-merge-requests-planning` from `main` at `499a22f` · Plan overview: [wave2-workchunks.md §5](wave2-workchunks.md#5-wave-3-after-the-merge) · Runs alongside [workchunk-w3a-relay-and-acp.md](workchunk-w3a-relay-and-acp.md)

This chunk does four things:
- Let an approver merge a Studio pull request, or add it to a merge queue, from Deliver. Studio checks first that GitHub's rules, checks and reviews are met on the exact head that was approved.
- Give agents tools that ask for things, such as reporting a blocker or requesting a wider environment, plus a first tool backed by a managed connection.
- Let a project plan through a model API (OpenAI Responses or Anthropic Messages) on one of its model connections, instead of an installed CLI.
- Show a harness's own subagents inside the parent attempt, and let pending approvals expire.

Chunk A carries Studio tools to Docker and pull runners and puts Claude and Pi on ACP at the same time. So this chunk leaves `adapters/*`, the runner packages and the tool channel alone.

Read first:
- [github-integration-plan.md](github-integration-plan.md) §3 "Permissions and authority", §5 "Merge policy", and Phase 5 in §7
- [core-mcp-plan.md](core-mcp-plan.md): "Attachment and call handling" steps 3–5, "Tool rollout" (the "Feedback and requests" and "Managed connectors" rows), "Operator controls and evidence", and Phase 3
- [runtime-expansion-plan.md](runtime-expansion-plan.md): "Which APIs to add" (direct model APIs), "Configuration and persistence", and Phase 3
- [calm-ui-alignment-plan.md](calm-ui-alignment-plan.md): "GitHub and delivery recovery", "Agents, model tiers, and ACP" (the approvals and delegation bullet), and Slices 3 and 5
- [workchunk-w2b-connections-and-ci.md](workchunk-w2b-connections-and-ci.md), for what wave 2 built

## Where wave 2 left things

| Piece | Today | File |
| --- | --- | --- |
| GitHub operations | Tokens are minted per operation: `inventory`, `read`, `fetch`, `push`, `pull-request`, and the four read-only observation kinds. Nothing can merge. | `packages/github-app/permissions.ts`, `service.ts`, `broker.ts` |
| Pull request state | `GitHubPullRequestRecord` holds state, draft, every head and `requiredChecks`. The CI model groups checks by producer and suite, and raises `ci-failed`. | `packages/contracts/index.ts`, `packages/github-app/ci-model.ts`, `ci.ts` |
| Deliver | Shows the batch, what failed, the CI timeline and grouped recovery. It has no merge or ready-for-review action. | `apps/studio-web/src/views/Integration.tsx`, `CiTimeline.tsx` |
| Studio tools | Two read tools, `package.get_spec` and `contract.get_schema`. The broker is read-only and records each call. | `packages/studio-tools/registry.ts`, `broker.ts` |
| Model connections | Anthropic and OpenAI connections with keys in the SecretStore, a probe, hosts, and execution profiles that pin a connection. | `apps/control-plane/src/model-connections.ts`, `ModelProviders.tsx`, `ExecutionProfiles.tsx` |
| Planning | `HarnessPlanProposer` runs an installed Pi, Claude or Codex CLI over a scratch snapshot. `DEVSTUDIO_PLANNER_HARNESS` pins one or turns planning off. | `packages/planning-engine/plan-proposer.ts` |
| Approvals | `AgentInteraction` of kind `approval` has no expiry. `approval-lapsed` fires only when the whole attempt times out. | `packages/contracts/index.ts`, `packages/workflow-runtime/summary.ts` |

## Ownership

| You own | You may touch lightly | Do not touch |
| --- | --- | --- |
| `apps/studio-web/`<br>`apps/control-plane/`, except chunk A's runner tool route file and its line in the runner path allowlist in `access.ts`<br>`packages/github-app/`<br>`packages/integration-engine/`<br>`packages/persistence/`<br>`packages/planning-engine/`<br>`registries/skills/`<br>`packages/skills/`, except the `claude.acp` and `pi.acp` rows of `discovery.ts`<br>In `packages/studio-tools/`: `TOOL_REGISTRY` entries, and call handlers in a new `handlers.ts` | `packages/contracts/index.ts`: only the fields listed under "Contract" below<br>`packages/workflow-runtime/engine.ts` and `summary.ts`: hunks marked `// wave3-B`<br>`packages/studio-tools/broker.ts`: one hook that sends a call to `handlers.ts`, marked `// wave3-B` | `adapters/*`, including `runtime-docker/egress.ts` and `model-proxy.mjs`<br>`packages/runner-transport/`, `apps/runner-daemon/`, `packages/execution-runtime/`<br>`registries/components/`, `conformance/`, `scripts/live-check.ts`<br>`devstudio-mcp.mjs`, `openStudioTools` and the channel code, and the runtime and integration gate in `compileToolManifest`<br>Chunk A owns these |

## Contract

Chunk A's brief lists its own fields. Add only these, and list each in the PR:
- **Merge.** A `GitHubMergeAuthorization` bound to the actor, repository ID, pull request node ID, head SHA, base branch, observed base SHA, method, merge mode (`direct` or `queue`) and policy revision. A `GitHubMergeOperation` recording `requested`, `queued`, `rejected` or `merged`, with the merge commit SHA once GitHub confirms it. Add `mergeability` facts to `GitHubPullRequestRecord` as GitHub reports them.
- **Tool effects.** `ToolDefinition.effect` gains `"request"`. Add `ToolInvocation.idempotencyKey?`, and a typed outcome for request tools: `accepted`, `pending`, `refused` or `duplicate`, with the record it made.
- **Connections for tools.** A `ToolConnection` record: workspace, provider, verified origin, allowed resource IDs, the tool IDs it backs, its state, and its last probe. Projects refer to it by ID.
- **Planner route.** A scoped setting key `plannerRoute`, either `{ kind: "harness", harness?: HarnessId }` or `{ kind: "api", connectionId: string, model: string }`. A plan records the route it used.
- **Approval expiry.** `AgentInteraction` of kind `approval` gains `expiresAt?`, and a scoped setting key `approvalTimeoutMinutes` sets it. Old interactions without it never expire, as today.

## Shared with chunk A

| Thing | A | B |
| --- | --- | --- |
| `packages/studio-tools/registry.ts` | The runtime and integration gate in `compileToolManifest`, and the exported `STUDIO_TOOL_ATTACHMENTS` table | `TOOL_REGISTRY` entries |
| `packages/studio-tools/broker.ts` | `openStudioTools` and the channel | One dispatch hook to `handlers.ts` |
| Child events | Produces `AgentEvent.child` from Claude ACP and the fixture | Draws the tree from it (B4). Build against injected test records until A lands. |
| Tool attachment wording | Exports `STUDIO_TOOL_ATTACHMENTS` and `relay` on the attempt | Leaves `toolWords.ts` as it is. The merge reviewer points it at A's table. |
| `runner.lost` | Emits the ledger event | Leaves the attention list as it is. The merge reviewer links the event to the existing `runner-unavailable` item. |

## Tracks

All four tracks can start together. B2's request tools reach real agents on Docker and pull runners only once chunk A's relay lands. Until then, native fixture runs cover the tests.

### B1. Governed merge and queue (GitHub Phase 5, Calm Slice 5 merge controls)

1. **Permissions.** Add `merge` and `ready-for-review` operation kinds to `OPERATION_PERMISSIONS`, each minted for one repository and that operation alone. An installation connected without `contents: write` keeps everything else and says which grant merging needs.
2. **Readiness.** Compute readiness from GitHub's own view, refreshed at the moment of the request:
   - the pull request's mergeability
   - the branch rules
   - required checks from the expected producers on the exact head
   - required reviews

   Studio verification and harness output do not count toward readiness. The authoring harness can never supply a required approval.
3. **Authorization.** An approver authorizes one merge. The authorization is bound to the fields listed under "Contract". At submission, Studio reads GitHub again. If the head, the base SHA, the reviews, a required check or the permission changed, it shows the new facts and asks for a fresh authorization.
4. **Submit.**
   - **Ready for review:** marking a draft ready is its own audited action, before merge.
   - **Direct merge:** use GitHub's merge endpoint with the expected head `sha` and the approved method. If an asynchronous merge endpoint is documented for the host, use it and poll its request; confirm which one is available.
   - **Merge queue:** where the rules require a queue, enqueue through GraphQL `enqueuePullRequest` with `expectedHeadOid`. Confirm the App can call it. Record the result as queued, watch the merge-group checks, and confirm the merge from the pull request's state.
   - Where the App cannot perform the operation the rules require, link to the pull request on GitHub and say why.
5. **Record.** Journal the intent before the request. Reconcile an unknown outcome by reading GitHub, never by sending again. Keep submitted, queued, rejected and merged as separate states. Record the merge commit SHA, and track post-merge CI on it as another check.
6. **Deliver.** Add a ready panel per pull request showing:
   - the reviewed head
   - the target
   - each requirement, met or outstanding
   - the method
   - **Mark ready for review**, **Merge** or **Join merge queue**, enabled only for an approver when every requirement is met

   Report submitted, queued and merged separately. A stale head or a moved base shows what changed, with **Recheck**.

**Done when:**
- Fixture HTTP tests show that each of these cannot merge through Studio:
  - a stale approval
  - a missing required check
  - a required check from the wrong producer
  - a changed head
  - a moved base
  - a viewer or operator acting alone
- A queue-required pull request is merged only after its merge-group checks pass, and the merge commit SHA is recorded from GitHub.
- A lost response after submission reconciles to the same outcome on restart, without a second merge request.
- `ui-flow` covers the ready panel in both themes, including a blocked requirement and a stale head.
- The PR lists the live pilot for the operator: one private test repository with branch rules, one with a merge queue.
- New tests: `tests/github-merge.test.ts`, and the ready panel in `tests/ui-flow.test.ts`.

### B2. Request tools and a connection-backed tool (MCP Phase 3)

1. **Request tools.** Add these to `TOOL_REGISTRY`, with handlers in `handlers.ts`:
   - `package.report_blocker`
   - `environment.request_expansion`
   - `decision.record`
   - `feedback.submit`
   - a pure `contract.validate` against an approved schema, with bounded input

   Each request makes a typed record and nothing more:
   - **A blocker** raises a `blocked` attention item linked to the attempt.
   - **An expansion request** goes through the existing environment expansion policy. Where policy allows a live change, the environment moves to its next revision and the run continues, as the fixture's expansion event does today (`tests/e2e-scenario.test.ts`). Otherwise the request becomes a plan change and a new attempt.
   - **A decision** is recorded as the agent's proposal, never as an approval.
2. **Journal and dedupe.** Journal each request before handling it. Deduplicate by attempt, tool and idempotency key, so a repeated call returns the first outcome. An ambiguous outcome is reconciled, never replayed.
3. **A connection-backed tool.** Add one read-only tool backed by a managed connection: `ci.get_results`, served from the GitHub App's sanitized CI evidence for the attempt's own pull request and head. It needs no new external service, and it exercises what a connector must handle:
   - **revoked consent:** a suspended installation
   - **resource substitution:** another repository or pull request
   - **schema drift**
   - **over-limit payloads**
   - **downtime**
4. **Settings → Connections.** Add a "Tool connections" section:
   - each connection's origin, allowed resources and tools
   - its last probe
   - its credential state
   - **Refresh** and **Revoke**

   Projects choose from workspace-approved connections. Keep tools off the task form unless a required connection blocks a step.

**Done when:**
- Fixture runs call each request tool, and each produces its record, its attention link and an audited outcome.
- An expansion request creates environment revision 2 and the run continues on native.
- A repeated call with the same key returns the first outcome, and a lost response does not make a second record.
- `ci.get_results` refuses another repository's or pull request's checks, a suspended installation, and an oversized result. Each refusal is recorded.
- The wave 2 tool tests pass unchanged, and old plans get no new tools.
- New tests: `tests/studio-tools-requests.test.ts` and `tests/studio-tools-connections.test.ts`.

### B3. Direct API planning (runtime Phase 3)

1. **Proposers.** Add `ResponsesPlanProposer` and `MessagesPlanProposer` beside `HarnessPlanProposer`:
   - They use the same scoped snapshot shaping, the versioned planning prompt and `plan-validation.ts`.
   - They give the model no tools.
   - They read the key from the connection through the model connection service. The key never leaves the controller.
2. **Route.** Resolve `plannerRoute` per project, through the scoped settings: task, then repository, project, workspace, installation, seed. `DEVSTUDIO_PLANNER_HARNESS` stays as an operator override. A route that names a revoked connection or a model the probe did not list fails before any request, with the reason.
3. **What leaves the workspace.** Before planning on an API route, show where the snapshot goes (the connection's origin) and what is sent. Plan approval shows the route and model the plan came from.
4. **Settings.** In Settings → Agents, or beside execution profiles, a project chooses its planning route. **Test planning** sends a small synthetic request and does not send project data.

**Done when:**
- Synthetic Responses and Messages servers cover streaming, an error, a timeout, a malformed plan that validation rejects, and fallback to the harness route when the project allows it.
- Redaction keeps the key and any secrets in the snapshot out of prompts, logs and evidence.
- Two projects in one workspace plan on different connections.
- The PR lists an authorized live test for the operator, on a disposable snapshot against each API, comparing plan quality with the CLI proposers.
- New test: `tests/api-planning.test.ts`.

### B4. Child sessions and approval expiry (Calm Slice 3)

1. **Child tree.**
   - In Run, group a harness's own subagents under the parent attempt, from chunk A's `AgentEvent.child`: label, state, and their events in order.
   - When the harness gives no child events, say so ("this agent does not report its subagents"). Do not draw an empty tree.
   - Review keeps the same grouping.
2. **Approval expiry.**
   - The engine sets `expiresAt` when it records an approval. Nothing times out a single approval today, so add a workspace setting with a default of 30 minutes, never later than the attempt's own time limit.
   - On expiry it answers with a rejection, records "no one answered in time", and the agent continues or ends its turn.
   - The approval card shows when it expires.
   - `approval-lapsed` now covers a single expired approval as well as a timed-out attempt.
   - An answer that arrives after expiry is refused with that reason.

**Done when:**
- `ui-flow` shows a fixture parent with two children, and a parent whose harness reports none.
- An approval left unanswered expires, the attempt carries on, and the attention item says why.
- A late answer is refused, and an approval from before this change still waits as it did.
- New tests: `tests/approval-expiry.test.ts`, with a Codex case in `tests/codex-interactions.test.ts`, and the tree in `tests/ui-flow.test.ts`.

## Out of scope for this chunk

- The subtask scheduler and Studio subtasks (ACP Phase 6b, skills Stages D and E). They get their own brief.
- Cross-harness CI diagnosis and repair (GitHub Phase 4). It needs the scheduler.
- Enterprise qualification (GitHub Phase 6).
- The Studio-owned coding loop on a direct API, and the Claude Agent SDK host.
- Anything in `adapters/*` or the runner packages, including the tool relay.

## Merge notes

Land chunk A first, because its contract changes are wider and B builds against them. Then the reviewer:
- points `TOOL_INTEGRATIONS` in `toolWords.ts` at chunk A's `STUDIO_TOOL_ATTACHMENTS`
- rewrites the "Docker and pull runners get a relay in a later release" text
- renders `relay` in the Tools disclosure
- connects B4's tree to A's real child events
- links `runner.lost` to the `runner-unavailable` attention item
- runs one fixture task from Work to Deliver on Docker. It should call a read tool and a request tool, and finish with an authorized merge on a fixture pull request.

## Handoff

- Open a draft PR early. Keep `npm run typecheck`, `npm test` (with `rg` on `PATH`), `npm run conformance` and the browser suites (`ui-flow`, `prompt-ui-flow`, `atomic-delivery-ui`, `publish-setup-ui`, `ui-preview`) green.
- Merge `main` into the branch before asking for review.
- In the PR description, list:
  - every new contract field
  - how old plans, old pull requests and old approvals behave
  - each "confirm" item above, and the upstream doc or API response that settled it
  - each check left for the operator, and what it needs (test repositories, an API key, an authorized live run)
- End with a table of the acceptance items above and the test that proves each one.
