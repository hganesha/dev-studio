# Workchunks: wave 1

December 5, 2026 · Baseline `main` at `00f833b` plus PR #18 (env secrets and runtime tiers)

This file splits the open design plans into two workchunks that can run at the same time. One agent takes each chunk. After both land, one reviewer merges and validates them. Each chunk document stands alone and can be handed to an agent as is.

| Chunk | Document | Suggested owner | Main areas |
| --- | --- | --- | --- |
| **A. Harness integration layer** | [workchunk-a-integration-layer.md](workchunk-a-integration-layer.md) | Codex (one long, mostly sequential backend run) | `adapters/*`, `packages/runner-transport`, harness registry, `03-harnesses.yaml`, capability probes |
| **B. Scope, skills, GitHub App and Studio surfaces** | [workchunk-b-scope-and-skills.md](workchunk-b-scope-and-skills.md) | Claude Code with subagents (it splits into five independent tracks) | `apps/studio-web`, `apps/control-plane`, `packages/persistence`, `packages/planning-engine`, `packages/integration-engine/github.ts`, `registries/skills`, new `packages/skills` and `packages/github-app` |

## 1. Where each plan stands

| Plan | Built on `main` (+ PR #18) | Not built |
| --- | --- | --- |
| [Prompt plan](prompt-plan.md) | Phases 0–5: templates, provenance, single render, overlay API, Settings → Prompts, trials and variants (PRs #10, #14, #17). | Nothing blocking. |
| [Remediation](remediation-plan.md) | Item 4 (model tiers, PR #11), 5c–5e, 7.1, and 7.4 and 7.7 (PR #18). | Items 2 and 3 need live runs on your machine. Items 7.2, 7.3 and 7.5–7.6 are open. |
| [Calm UI alignment](calm-ui-alignment-plan.md) | Single Settings heading (PR #11). Prompts editor (#17). Model tiers UI (#11). Settings → Environments (#18). | Slice 1 is still open. With zero repos the Work footer says “Ready to run” (`Launchpad.tsx:23`). The run view shows “Live” for the event-stream connection (`Cockpit.tsx:143`). Review says “No secrets added” for a pattern scan (`ui.tsx:183`). Runners counts declared members as ready (`Runners.tsx:38`). The step drawer has no dialog role or focus handling. There is no Studio workspace or project scope, no effective-settings API, and no Agents or Connections section. Slices 3–5 are open too. |
| [Runtime expansion](runtime-expansion-plan.md) | `HarnessCapabilities.integration` exists, but holds free text such as `"Claude Agent SDK"`, which the Claude adapter does not use. Codex picks App Server or exec internally. | All phases. There are no integration IDs, no typed launch descriptor, no execution profile, no SDK host and no model connections. |
| [ACP plan](acp-plan.md) (copied from `c506a06`) | Nothing. `CodexAppSession` has the JSON-RPC machinery that Phase 0 extracts. | All phases. |
| [Core MCP](core-mcp-plan.md) | Only the read-only planner passes `--strict-mcp-config`. | All phases. The Claude, Codex and OpenCode coding adapters report `supports.mcp: true` with nothing attached. The `capability.gateway` probe runs `node --version`. |
| [Skill/ACP alignment](skill-acp-alignment-plan.md) | `SkillSpec` and `WorkPackage.spec.skillLock` (id, version, digest) work. Skill procedures reach agents through the task brief. | Stages A–F. |
| [GitHub App integration](github-integration-plan.md) | Token-backed draft delivery: `GitHubPublisher` reads `DEVSTUDIO_GITHUB_TOKEN`, pushes with a ref lease and creates or reuses a draft PR. Group compensation and the rollback check script (PR #8). PR #18's encrypted secret store can hold App keys. | Phases 1–6. There is no App identity, installation broker, repository binding, webhook inbox, CI tracking, repair or governed merge. |
| [Harness skills catalog](harness-skills-catalog.md) | `registries/skills/skills.yaml` has workflow-layer skills only. | Domain skills, bundles, bindings, project profiles and the four pilot bindings. The OpenCode (`1.0.100`) and Pi (`0.10.0`) seeds predate native skills. |

## 2. Dependencies

```mermaid
flowchart LR
  subgraph A[Chunk A: integration layer]
    A1[Integration IDs + launch descriptor<br/>runtime P0] --> A3[ACP client on fixture<br/>ACP P1]
    A2[JsonRpcPeer<br/>ACP P0] --> A3
    A1 --> A4[Accurate capability and probe model<br/>MCP P0]
  end
  subgraph B[Chunk B: scope, skills, surfaces]
    B1[Calm fixes + a11y<br/>UI slice 1a] 
    B2[Workspace/project scope + effective settings<br/>UI slice 1b]
    B3[Skill bundle, binding, lock + staging + evidence<br/>skills stage A]
    B4[Pilot bundles: review.code, ui.design<br/>catalog §6]
    B5[GitHub App + repo binding + App draft PRs<br/>GitHub P1–2]
    B3 --> B4
    B2 --> B5
  end
  A1 -. "integration ID strings (agreed below)" .-> B3
  A4 -. "probe fields rendered at merge" .-> B2
  A3 --> W2[Wave 2]
  B2 --> W2
  B3 --> W2
```

The dependencies that decided the split:

1. **Integration IDs come first.** ACP's `cli | acp | auto` protocol setting, skill bindings' `launchMode`, MCP's “supported / attached / available / used” readings, and execution profiles all name a specific harness integration. Chunk A defines them. Chunk B uses the agreed strings below and does not import a type that does not exist yet.
2. **Scope comes before per-feature settings.** Execution profiles, model connections, MCP connections and project skill profiles all live at a workspace or project scope. Chunk B builds that scope now so wave 2 does not have to retrofit it.
3. **Skills Stage A needs no transport work.** It extends the lock, stages bundles into the checkout and records evidence on today's CLI and App Server paths. It can run beside ACP Phases 0–1, as the alignment plan says.
4. **GitHub Phases 1–2 belong with scope.** The plan binds installations and repositories to a Studio workspace, keeps the App key in PR #18's secret store, and adds Settings → Connections. All three are in chunk B, and none touch adapters. Phases 3–5 (webhooks, CI, cross-harness repair, merge) need a public webhook URL, the skill model and a second harness, so they wait for wave 2.
5. **MCP Phase 1 and ACP Phases 2–6 wait for wave 2.** MCP Phase 1 needs the probe model (A) and a place to configure connections (B). ACP for real harnesses needs the fixture client (A) and seed upgrades that need your machine.

## 3. Contract agreed before both chunks start

Both chunks touch `packages/contracts/index.ts` and `packages/workflow-runtime/engine.ts`. Keep these names so the merge is mechanical.

**Integration IDs** (`<harness>.<mode>`). Chunk A defines `type HarnessIntegrationId` with these values. Chunk B types the field as `string` and adds a `// TODO(wave1-merge)` where it should narrow.

| ID | Meaning |
| --- | --- |
| `claude.cli` | `claude -p --output-format stream-json` (today's path) |
| `claude.agent-sdk` | Reserved for wave 2 |
| `claude.acp` | Reserved for wave 2 |
| `codex.app-server` | Codex App Server JSON-RPC (today's preferred path) |
| `codex.exec` | `codex exec --json` |
| `opencode.cli` | `opencode run --format json` |
| `opencode.acp` | Reserved for wave 2 |
| `pi.cli` | `pi --mode json -p` |
| `fixture.cli` | Today's scripted fixture |
| `fixture.acp` | Built in chunk A |

**Field ownership in contracts.**

| Field or type | Owner |
| --- | --- |
| `HarnessIntegrationId`, `HarnessCapabilities.integration` (reshaped), `HarnessCapabilities.surfaces`, `LaunchDescriptor`, `ExecutionAttempt.integration` | A |
| `SkillBundle`, `SkillBinding`, the `skillLock` entry extension, `ExecutionAttempt.skillEvidence`, `StudioWorkspace`, `Project`, `projectId` on initiatives, GitHub App connection and repository-binding records | B |

**File ownership.** A owns the existing files under `adapters/` and `packages/runner-transport/`. B may add new files under `adapters/` but must not edit existing adapter files. B owns `apps/studio-web/` except where chunk A is told to add one line. Each chunk inserts its own hunks into `engine.ts` around dispatch and adds a short comment naming the chunk.

## 4. Order and merge protocol

1. **Before starting:** merge PR #18 into `main`. Both chunks branch from that commit: chunk A on `codex/wave1-integration-layer`, chunk B on `claude/wave1-scope-skills`.
2. **While running:** each chunk keeps `npm run typecheck`, `npm test` and `npm run conformance` green on its branch and opens a draft PR early. Neither merges the other's branch.
3. **Review:** the reviewer runs a code review on each PR against its chunk's acceptance list and sends findings back to that chunk's agent.
4. **Merge:** land A first, because B's edits to adapters are additive. Rebase B onto it, swap B's `string` fields for `HarnessIntegrationId`, and render A's probe and integration fields in the B surfaces marked `TODO(wave1-merge)`.
5. **Validate after both are merged:** typecheck, `npm test`, `npm run conformance`, the browser suites (`ui-flow`, `prompt-ui-flow`, `atomic-delivery-ui`, `publish-setup-ui`) with Chromium installed, `npm run demo` on the fixture, and the shared-remote suite. Then run one fixture initiative from Work to Deliver. It should show the integration ID, the skill evidence and the project scope on the attempt, and its delivery should go through the fixture GitHub App path.

## 5. Wave 2, after the merge

Superseded by [wave2-workchunks.md](wave2-workchunks.md), planned after wave 1 merged. The table below is the first sketch.

| Likely owner | Work |
| --- | --- |
| Codex | MCP Phases 1–2: the `devstudio-mcp` broker and stdio server, Claude `--mcp-config` with strict isolation, then the Docker and pull-runner relay. ACP Phase 2 on OpenCode after upgrading its seed past `1.0.190`. |
| Claude Code | Runtime expansion Phase 1 (shared SDK host and the Claude Agent SDK adapter), or ACP Phase 3 (Claude over ACP, with the parity check). Skills Stage B (ACP fixture skill commands) and the Codex App Server `skills/list` binding. Calm UI Slice 3 surfaces: the protocol on Agents and one approval card for ACP and App Server. Settings → Connections for model connections (runtime expansion Phase 2). |
| Either | GitHub Phase 3 (signed webhook inbox, CI tracking by exact head), then Phase 4 (cross-harness CI diagnosis and repair), which needs skills and a second harness. |
| You | Live checks on your machine (remediation items 2 and 3), seed upgrades for OpenCode and Pi, registering a test GitHub App, and the live pilot with PATs disabled on a private test repository. |
