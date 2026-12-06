# Workchunk wave 2 B: connections, CI and agent settings

Wave 2 · Branch `claude/wave2-connections-ci` from `main` at `48b079d` · Overview and merge protocol: [wave2-workchunks.md](wave2-workchunks.md)

This chunk does five things:
- See CI and reviews on Studio's draft pull requests through the GitHub App, with or without a public URL.
- Let a project choose its model providers and execution profile, so Docker egress follows those choices instead of a fixed host list.
- Let operators choose each harness's integration and protocol, and steer a run the way its integration allows.
- Give projects an ordered skill profile, and add two more pilot bundles.
- Finish Calm UI's leftover wording and attention links.

Chunk A builds the Studio tool path and real-harness ACP at the same time, so this chunk leaves existing adapter files alone, apart from the two egress files named below.

Read first:
- [github-integration-plan.md](github-integration-plan.md) §§4 (“Observe CI independently of the coding harness”), 6 and 7 Phase 3
- [runtime-expansion-plan.md](runtime-expansion-plan.md): “Configuration and persistence”, “Operator surfaces” and Phase 2 of “Rollout and release checks”
- [calm-ui-alignment-plan.md](calm-ui-alignment-plan.md): Slices 3–4 and the screen table
- [harness-skills-catalog.md](harness-skills-catalog.md) §§3 and 6

## Ownership

| You own | You may touch lightly | Do not touch |
| --- | --- | --- |
| `apps/studio-web/`<br>`apps/control-plane/`, except chunk A's broker route file<br>`packages/github-app/`<br>`packages/persistence/`<br>`packages/planning-engine/`<br>`registries/skills/`, except the `review-code` bundle's Codex binding<br>`packages/skills/`, except the `*.acp` and `codex.*` rows of `discovery.ts` and `acp-commands.ts`<br>`adapters/runtime-docker/egress.ts` and `model-proxy.mjs` (this wave only) | `packages/contracts/index.ts`: only the fields listed in [wave2-workchunks.md §3](wave2-workchunks.md#3-contract-agreed-before-both-chunks-start)<br>`packages/workflow-runtime/engine.ts`: hunks marked `// wave2-B` | All other existing files in `adapters/*`<br>`packages/runner-transport/`<br>`apps/runner-daemon/`<br>`packages/execution-runtime/`<br>`registries/components/`<br>The new MCP package<br>Chunk A owns these |

## Tracks

All five tracks can start together.
- **B3** reads chunk A's list of harnesses verified for ACP. Until A lands, use the fixture only, behind a `TODO(wave2-merge)`.
- **B4's** live pilots wait on the operator confirming the seed upgrades. The fixture covers the tests.
- **B5** renders chunk A's tool evidence at merge.

### B1. CI and review visibility (GitHub Phase 3, Calm Slice 4)

1. **Signed webhook inbox.** Add a GitHub webhook route on its own narrow ingress. It works outside the role gate but never outside the signature check.
   - Verify the HMAC over the raw body with the connection's webhook secret, which wave 1 already stores.
   - Persist each delivery by delivery ID before processing, so a replay is a no-op.
   - Accept only the events Studio uses: `check_run`, `check_suite`, `status`, `workflow_run`, `pull_request`, `pull_request_review` and `installation*`.
2. **Reconcile and poll.** A worker reconciles inbox entries in order of what they describe, not order of arrival.
   - Polling through the App covers the same state when no public URL exists or deliveries were missed. Polling alone must be a complete mode.
   - Installation events update installation health and binding state, reusing wave 1's records.
3. **CI by exact head.** Store CI and review state keyed by repository and exact head SHA. A run for an older head never colours the current one.
   - Add read operation kinds and required permissions for `actions`, `checks` and `statuses` (read).
   - Installations connected before this change show those as missing permissions. They keep delivering, and CI simply shows "not visible: grant Checks read".
4. **UI.**
   - Deliver shows a timeline per repository: pushed, draft opened, checks (with counts and failing names), reviews.
   - Repository detail shows the binding's permissions and the branch's required checks when GitHub reports them.
   - Attention gets an item for failing CI on a delivered draft.
   - Personal `gh` and legacy token deliveries show CI only if polling with that credential is allowed. Otherwise they say "CI not tracked for this delivery".

**Done when:** everything runs against fixture HTTP, with no live GitHub. Tests cover:
- a bad signature
- a replayed delivery
- out-of-order events
- a head that moved, where the old CI is ignored
- polling-only mode reaching the same state as webhooks
- an uninstalled App
- an installation missing Checks read
- redaction of log excerpts and payloads

New tests: `tests/github-ci.test.ts` and `tests/github-webhooks.test.ts`, plus additions to `ui-flow`. A live webhook check through a tunnel is for the operator to run.

### B2. Model connections and execution profiles (runtime expansion Phase 2)

1. **Model connections.** Add a `ModelConnection` record at workspace scope with:
   - the provider
   - an optional base URL
   - a credential reference in PR #18's secret store
   - the models it was probed with, and when

   Settings → Connections gets a "Model providers" section beside GitHub, with probe, refresh and revoke. No response, event, brief or log carries a key.
2. **Execution profiles.** Add the scoped setting key `executionProfile`. A profile names:
   - the harness
   - the integration choice
   - the model connection
   - the tier table to use

   It resolves through the wave 1 order and honours policy locks. A task can choose a profile explicitly. Agents shows profiles. Effective settings shows each profile value's source.
3. **Egress from connections.** Docker egress allows the hosts of the bound model connections, instead of the fixed hostname map in `environment-factory/runtime-planner.ts`. Change `adapters/runtime-docker/egress.ts` and `model-proxy.mjs`, which this chunk owns for the wave.
   - The provider credential is injected by the controller-side proxy, never placed in the harness environment, where the runtime allows it.
   - Where it cannot be injected that way, say so in preflight.
4. **Legacy.** A task with no profile runs exactly as today, with the same egress and environment variables. Approved plans keep their digests.

**Done when:**
- A project's profile applies to its tasks after a restart, and another project's stays isolated.
- A locked profile holds against narrower scopes.
- Docker egress for a run lists only its connection's hosts.
- A revoked connection blocks before the first turn with a reason.
- A key never reaches responses, events, briefs, logs or the data directory in clear.
- New tests: `tests/model-connections.test.ts` and `tests/execution-profiles.test.ts`, plus additions to `scope-settings`.

### B3. Agent integration settings and steering (Calm Slice 3, first half)

1. **Integration and protocol per harness.**
   - Add the scoped key `harnessIntegrations` (shape in the overview §3). It is edited on Settings → Agents, with the YAML `harnessSettings` as the seed.
   - The engine passes the effective value to `selectIntegration`.
   - Agents shows each runner's probed integrations with probe time, and marks which harnesses are verified for ACP from chunk A's list.
   - Choosing an unverified or unavailable protocol shows the preflight reason before anyone runs a task.
2. **Steering choices.** The run view offers "Send now", "Queue for the next turn" and "Interrupt and steer", but only those the active integration supports:
   - ACP: all three
   - App Server: what it supports
   - CLI: "Queue for the next attempt"

   Each choice is recorded on the attempt with who chose it.

**Done when:**
- An integration chosen at project scope applies to that project's next attempt, and another project keeps its own.
- An unavailable choice fails preflight before a model turn.
- The run view shows only the steering choices the integration supports.
- An ACP fixture run takes an interrupt-and-steer from the UI.
- Tests: additions to `scope-settings`, `ui-flow` and `tests/acp-engine-cancel.test.ts`.

### B4. Project skill profiles and two pilots (catalog §§3 and 6)

1. **Profiles.**
   - Add the scoped key `skillProfile`: an ordered list of skill IDs with optional binding policies, at project or repository scope.
   - Projects suggests a profile from the repository scanner's facts, for example a schema directory suggests the database skills.
   - The Plan drawer shows the skills a step inherits from the profile, and lets an approver drop or reorder them before approval.
   - Planning locks them as it locks other skills.
2. **Pilot bundles,** written for Studio, not copied from upstream text:
   - `database.schema.design` with `database.migration`. The first native route is OpenCode.
   - `testing.browser`. The first native route is Pi.

   Add `opencode.cli` and `pi.cli` discovery rows only when you confirm each tool's skill directory against its documentation, and record the source. Until then they bind through the task brief. Acceptance uses existing verifiers, for example a migration that applies and rolls back on the fixture database.

**Done when:**
- A project's profile reaches its plans after a restart.
- Old plans keep their locks and digests.
- Both pilots load, lock, stage or fall back, and verify on the fixture.
- Live OpenCode and Pi runs are listed for the operator once the seeds are confirmed.
- Tests: additions to `skills-pilots` and `scope-settings`, plus `tests/skill-profiles.test.ts`.

### B5. Calm leftovers and tool evidence

1. **Eligibility wording** on Environments and Runners: "Can run now", "Configured, runner offline", "Waiting for capacity" and "Needs setup".
2. **Durable attention links** for:
   - a runner becoming unavailable under a queued step
   - an approval that expired
   - a partial rollback
3. **At merge, render chunk A's tool evidence.**
   - Run and Review get a compact "Tools" disclosure with the manifest, attachment, probe and each invocation's outcome.
   - The Plan drawer lists required and optional tools.
   - Preflight explains a missing or unrelayed tool.
   - Mark each spot `TODO(wave2-merge)` until A lands.

**Done when:** `ui-flow` covers each wording and link, and the browser suites pass in both themes at 1024, 1280 and 1440 pixels.

## Out of scope for this chunk

The following are left out:
- GitHub Phases 4–6: repair, governed merge and Enterprise.
- Subtasks.
- MCP request tools and connectors.
- Direct API planning.
- The Claude Agent SDK host.
- Edits to adapter files other than the two egress files.

## Handoff

- Open a draft PR early. Keep `npm run typecheck`, `npm test` (with `rg` on `PATH`), `npm run conformance` and the browser suites green.
- Merge `main` into the branch before review.
- In the PR description, list each `TODO(wave2-merge)` and how legacy records behave.
- End with a table of the acceptance items above and the test that proves each one.
