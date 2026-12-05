# Workchunk A: harness integration layer

Wave 1 · Branch `codex/wave1-integration-layer` from `main` after PR #18 merges · Overview and merge protocol: [workchunks.md](workchunks.md)

Give every way of driving a coding harness a stable **integration ID**, carry the chosen integration through dispatch and runner jobs, report capabilities honestly, and add a generic **ACP client** proven against a scripted ACP fixture agent. This chunk adds no new product surface. It makes the layer that ACP, MCP, skill bindings and execution profiles all depend on.

Read first: [runtime-expansion-plan.md](runtime-expansion-plan.md) (Phase 0 and “Runtime changes” 1), [acp-plan.md](acp-plan.md) (§§4–6, Phases 0–1), [skill-acp-alignment-plan.md](skill-acp-alignment-plan.md) §1 rows 2–4 and §3 “Native child sessions”, and [core-mcp-plan.md](core-mcp-plan.md) Phase 0.

## Ownership

| You own | You may touch lightly | Do not touch |
| --- | --- | --- |
| Existing files in `adapters/*`, `packages/runner-transport/`, `apps/runner-daemon/`, `registries/components/03-harnesses.yaml` and `04-capabilities.yaml`, `packages/environment-factory/` probe and readiness code, `conformance/`. New: `adapters/harness-common/jsonrpc.ts`, `adapters/harness-acp/`, `adapters/harness-fixture/acp-agent.mjs`. | `packages/contracts/index.ts` (only the fields listed in [workchunks.md §3](workchunks.md#3-contract-agreed-before-both-chunks-start)). `packages/workflow-runtime/engine.ts` dispatch, with hunks marked `// wave1-A`. In `apps/studio-web`, only the session-line label in `Cockpit.tsx` and the capability column in `Governance.tsx`. | Settings, Work, Plan or Review views. `packages/persistence/`, `packages/planning-engine/`, `registries/skills/`, `apps/control-plane/src/access.ts`. Chunk B owns these. |

## Tasks, in order

### A1. Integration IDs and a typed launch descriptor (runtime expansion Phase 0)

1. Add `type HarnessIntegrationId` with the values in [workchunks.md §3](workchunks.md#3-contract-agreed-before-both-chunks-start). Reshape `HarnessCapabilities.integration` to `{ preferred: HarnessIntegrationId; fallback: HarnessIntegrationId | null; active: HarnessIntegrationId | null }`. Move the display text to `integrationLabels: Record<HarnessIntegrationId, string>` so Governance keeps its wording. Fix the inaccurate claims: Claude's preferred integration is `claude.cli` today, and Agent SDK, OpenCode server and Pi RPC are listed as “planned” in the label text, not as preferred.
2. Make `adapters/harness-common/registry.ts` resolve `(harness, integrationId)` to an adapter. Split Codex's internal App Server/exec choice into two explicit integrations. Keep auto-selection at the `0.171` threshold as the default.
3. Add a per-harness setting `integration: "auto" | HarnessIntegrationId` with an operator override `DEVSTUDIO_HARNESS_INTEGRATION=codex:exec,claude:cli` for live-check and CI. `auto` keeps today's behaviour. A forced integration that is unavailable fails preflight with a reason before the first model turn.
4. Add an immutable, non-secret `LaunchDescriptor` to the execution request and to runner jobs: `{ v: 1, harness, integrationId, requirement: "auto" | "required", expectedVersion?, contextDigest }`. Version the runner job contract. A worker that does not support a descriptor rejects the job before launch. Replace the separate controller-side and worker-side Codex interactivity inference with the descriptor plus a capability handshake. Jobs without a descriptor use the legacy path.
5. Record `ExecutionAttempt.integration = { id, requested, reason, binaryVersion, protocolVersion?, agentInfo? }` and put the ID in the `session.started` event. Change the session line in `Cockpit.tsx` to show it (one label).

**Done when:** existing saved plans and fixture paths still run. The mock Responses provider exercises App Server on local and pull-runner paths (`tests/codex-interactions.test.ts`). A forced `codex.app-server` on a runner that cannot provide it fails before a model turn. The attempt and the session line name the integration. New tests: `tests/integration-selection.test.ts`.

### A2. Shared JSON-RPC peer (ACP Phase 0)

Extract `JsonRpcPeer` (framing, ID matching, timeouts, inbound requests and notifications) from `CodexAppSession` into `adapters/harness-common/jsonrpc.ts`. Move Codex onto it.

**Done when:** `tests/codex-interactions.test.ts` and the conformance suite pass unchanged.

### A3. Honest capability and probe model (core MCP Phase 0)

1. Split each optional surface into what the adapter or upstream declares and what Studio has attached and probed: `HarnessCapabilities.surfaces: { mcp, acp, skills, subagents }`, each `{ declared: boolean; attached: boolean; probe?: { ok: boolean; at: string; detail?: string } }`. Today every `mcp.attached` is `false`.
2. Stop counting the `capability.gateway` Node probe as tool availability. `capability.studio-client` reports “not available: no bridge installed” until wave 2 ships one.
3. Runner registration reports probed integrations per harness (for example, whether App Server is supported and whether an ACP command answers `initialize`). Store them with probe time on the runner record.
4. Governance's capability column shows “Upstream supports MCP · not attached by Studio” instead of a bare tick.

**Done when:** no surface reports MCP as available. The default no-tool run and old plans work. `tests/harness-capabilities.test.ts` covers declared vs attached vs probed.

### A4. ACP client against a scripted fixture agent (ACP Phase 1, with the alignment plan's changes)

Build `adapters/harness-acp/` as laid out in ACP plan §4.1: `client.ts` (`AcpSession`), `adapter.ts` (`AcpHarnessAdapter`, `acpHarness(config)`), `events.ts`, `permissions.ts`. Use `JsonRpcPeer`. Register `fixture.acp`.

- **Handshake.** `initialize` with `protocolVersion: 1`, `fs` and `terminal` capabilities **false**, `plan: {}`, and no elicitation. `session/new` with the workspace `cwd` and `mcpServers: []`. Record `agentInfo` on the attempt.
- **Events.** Map per ACP plan §4.5. Buffer `agent_message_chunk` by `messageId`. Normalize `available_commands_update` into a session-local command inventory on the attempt, which skill bindings will match against in wave 2. Do not leave it as a raw event.
- **Permissions.** Convert each harness's existing policy into a neutral rule set (allowed kinds, a shell-prefix allowlist, denied kinds). Start with `claudeToolPolicy` and the fixture. Map requests to `allow_once`, `reject_once`, or an `AgentInteraction` of kind `approval` when someone can answer. Never select the `*_always` options. Answer every pending request with `cancelled` on cancel. Record each decision with the matched rule and who decided.
- **Steering and cancel.** Queue an instruction and send it as a new `session/prompt` after `end_turn`. Support interrupt-and-steer (`session/cancel`, wait, prompt). Cancel is `session/cancel`, then terminate after a grace period. Map `stopReason`s as in ACP plan §4.4.
- **Child sessions** (alignment plan §3). Advertise `clientCapabilities.subagents: {}` only on the fixture. Track the child tree per connection, attribute child messages, tools and permissions to `data.subagent`, and keep the peer alive after the root `end_turn` while child work remains, with a bounded drain deadline. Stop the process before collecting the diff.
- **Protocol setting.** `protocol: "cli" | "acp" | "auto"`. It defaults to `cli`. Only `fixture` is on the verified list.
- **Fixture agent** `adapters/harness-fixture/acp-agent.mjs`, driven by the work package's fixture block. Script these cases: message chunks and a plan, tool calls with diffs, an allowed, a rejected and a human-answered permission, refusal, `max_tokens`, cancel mid-turn, steering between turns, an advertised command list that changes mid-session, two child sessions with a nested permission and a late update after the root `end_turn`.

**Done when:** the node-service demo (`npm run demo`) runs end to end on `fixture.acp` natively. Docker is an opt-in test. The run answers one approval through the existing interaction API, which the Codex approval card already renders, and takes one steer between turns. Conformance adds `harness:fixture@acp`. Policy tests reuse the cases in `tests/claude-tool-policy.test.ts`, including shell-allowlist escapes. A remote-runner test relays stdin through `writeInput`. New tests: `tests/acp-client.test.ts` and `tests/acp-permissions.test.ts`.

## Out of scope for this chunk

Real harnesses over ACP (OpenCode, Claude, Pi), the `devstudio-mcp` server and broker, the Agent SDK host, model connections, skill staging, and any UI beyond the two lines above. These are in wave 2 or in chunk B.

## Handoff

Open a draft PR early and keep `npm run typecheck`, `npm test` and `npm run conformance` green. In the PR description, list each new contract field, how legacy records and jobs behave, and anything you marked `(confirm)` against the live ACP spec. End with a short table of the acceptance items above and the test that proves each one.
