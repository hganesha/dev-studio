# Workchunks: wave 2

December 5, 2026 · Baseline `main` at `48b079d`: wave 1 (PRs #20, #21, #23) and the desktop launchers with personal GitHub delivery (PR #22)

Wave 2 splits the remaining plan work into two chunks that run at the same time, plus a track only you can run. Each chunk document stands alone and can be handed to an agent as is. When both land, one reviewer merges and validates them, as in [wave 1](workchunks.md).

| Chunk | Document | Suggested owner | Main areas |
| --- | --- | --- | --- |
| **A. Studio tools and real-harness protocols** | [workchunk-w2a-tools-and-protocols.md](workchunk-w2a-tools-and-protocols.md) | Codex (adapter-heavy and mostly sequential; the Codex, OpenCode and Pi binaries are on its machine) | `adapters/*`, `packages/runner-transport`, `apps/runner-daemon`, a new MCP package, `packages/execution-runtime`, `registries/components` |
| **B. Connections, CI and agent settings** | [workchunk-w2b-connections-and-ci.md](workchunk-w2b-connections-and-ci.md) | Claude Code with subagents (five independent tracks) | `apps/control-plane`, `apps/studio-web`, `packages/github-app`, `packages/persistence`, `packages/skills` (except ACP rows), `registries/skills` |
| **Operator** | §6 below | You | Live accounts, seeds on your machine, signing, decisions |

## 1. Where each plan stands

| Plan | Built on `main` | Wave 2 | Later |
| --- | --- | --- | --- |
| [ACP](acp-plan.md) | Phases 0–1 on the fixture only. `fixture.acp` is hard-coded in `registry.ts:64`, `engine.ts:536`, `worker.ts:139` and `integration-probes.ts`. | Phase 2 (OpenCode over ACP) and generalizing the fixture-only paths (A1). | Phase 3 (Claude), Phase 4 (Pi), Phase 5 (tools and plan events), Phase 6 (child sessions and subtasks). |
| [Core MCP](core-mcp-plan.md) | Phase 0: declared, attached and probed surfaces. No MCP code or dependency. | Phase 1: registry, manifest, broker, stdio server, fixture client and Claude `--mcp-config` (A4). | Phase 2 (Docker and pull-runner relay, Codex, OpenCode), Phase 3 (requests and a connector), Phase 4 (ACP and delegation). |
| [Runtime expansion](runtime-expansion-plan.md) | Phase 0: integration IDs, launch descriptor, selection and override. | Phase 2: model connections and execution profiles (B2). | Phase 1 (SDK host and Claude Agent SDK), Phase 3 (direct API planning), Phase 4. |
| [Skill/ACP alignment](skill-acp-alignment-plan.md) | Stage A on CLI transports, but not the Codex App Server bindings. | Rest of Stage A: Codex `skills/list` and `review/start` (A3). Stage B: ACP command inventory against locked bindings (A2). | Stage C (Claude and Pi parity), Stages D–E (subtasks), Stage F. |
| [Skills catalog](harness-skills-catalog.md) | Pilots `review.code` and `ui.design`. | Project skill profiles and the database and browser-testing pilots (B4). | The other catalog IDs; promotion runs (§7.5). |
| [GitHub](github-integration-plan.md) | Phases 1–2, plus personal `gh` delivery from #22. No webhook route; no actions, checks or statuses permissions. | Phase 3: signed webhook inbox, polling fallback, CI by exact head, PR timeline (B1). | Phase 4 (cross-harness repair, needs subtasks), Phase 5 (governed merge), Phase 6 (Enterprise). |
| [Calm UI](calm-ui-alignment-plan.md) | Slices 1–2. | Slice 3 settings and steering (B3), Slice 4 with B1, and the leftover wording and attention links (B5). | Slice 3 child tree and subtasks, Slice 5 (repair and merge). |
| [Remediation](remediation-plan.md) | Items 1, 4 (tiers), 5, 7.1, 7.4, 7.7; 7.5 mostly settled by #22. | OpenCode honours model tiers (A1). | Items 2, 3, 7.2 and 7.3 are live runs (§6). 7.6 (cloud runtimes) waits for your choice of target. |
| Desktop ([acceptance](desktop-d1-d5-acceptance.md)) | D1–D5 in code. | Nothing in code. | Release gates on real machines (§6). |

`core-and-ui-fix-plan.md` is done. `harness-implementation-plan.md` and `harness-review.md` are superseded by the harness integrity tests.

## 2. Dependencies

```mermaid
flowchart LR
  subgraph A[Chunk A: tools and protocols]
    A1[Seeds + ACP beyond the fixture<br/>OpenCode over ACP] --> A2[Skills Stage B<br/>ACP command inventory]
    A3[Codex skills/list + review/start]
    A4[MCP Phase 1<br/>broker, stdio server, Claude --mcp-config]
  end
  subgraph B[Chunk B: connections, CI, settings]
    B1[GitHub Phase 3<br/>webhooks, polling, CI by head]
    B2[Model connections + execution profiles]
    B3[Agent integration settings + steering]
    B4[Project skill profiles + two pilots]
    B5[Calm leftovers + tool evidence UI]
  end
  A1 -. "seed versions" .-> B4
  A1 -. "verified ACP list" .-> B3
  A4 -. "tool evidence fields, rendered at merge" .-> B5
  A4 --> W3[Wave 3]
  B1 --> W3
  B2 --> W3
```

The dependencies that decided the split:

1. **Adapters stay with one owner.** Everything that edits an existing adapter, the runner daemon or the runner job contract is in A. B gets one stated exception, the Docker egress files that B2 must change (§3).
2. **MCP Phase 1 comes before anything that uses tools.** ACP Phase 5, MCP Phases 2–4, the subtask tool and GitHub repair all build on one broker and one stdio server. A ships it on native runs with the fixture and Claude. Docker and pull-runner relay wait for wave 3.
3. **Settings land on the scope built in wave 1.** Execution profiles, per-harness integration choices and project skill profiles are new scoped settings, so they resolve task → repository → project → workspace → installation → seed and honour locks.
4. **GitHub Phase 3 needs no harness.** It reads CI and reviews through the App and works with polling when there is no public URL. Phase 4 (repair with another harness) needs the subtask scheduler, so it waits.
5. **One subtask scheduler, later.** ACP Phase 6b, MCP delegation, skills Stages D–E and GitHub Phase 4 all need the same scheduler (`parentExecutionId`, snapshot, budget, apply). It is wave 3's centrepiece, built on A4's broker.

## 3. Contract agreed before both chunks start

Both chunks touch `packages/contracts/index.ts`, `packages/workflow-runtime/engine.ts` and `packages/skills/discovery.ts`. Keep these names so the merge stays mechanical. Mark each engine hunk `// wave2-A` or `// wave2-B`.

**Field ownership in contracts.**

| Field or type | Owner |
| --- | --- |
| `ToolDefinition`, `ToolManifest`, `ToolInvocation`, `ExecutionAttempt.tools` (`{ manifestDigest, attached: { server, transport, probe }[], invocations: ToolInvocation[] }`), `HarnessCapabilities.surfaces.mcp` values | A |
| ACP-derived `SkillEvidence.advertised` values, `native-workflow` binding for `review.code` on `codex.app-server` | A |
| `ModelConnection`, `ExecutionProfile`, scoped setting keys `executionProfile`, `harnessIntegrations` and `skillProfile`, GitHub CI and review records, `PullRequestRouting` additions | B |

**Settings the engine reads.** B adds the scoped key `harnessIntegrations: Partial<Record<HarnessId, { integration?: "auto" | HarnessIntegrationId; protocol?: "cli" | "acp" | "auto" }>>`. The engine passes the effective value into chunk A's `selectIntegration` in place of the YAML `harnessSettings`, which stays the seed. A keeps the `selectIntegration` signature (`harness, settings, probes, …`) stable and exports the list of harnesses verified for ACP (today the `harness !== "fixture"` check in `registry.ts`) as a named constant that B3 can read. If either changes, A says so in its PR.

**Skill discovery table.** In `packages/skills/discovery.ts`, A owns the rows for `*.acp` and `codex.*`. B owns `claude.cli`, `opencode.cli`, `pi.cli` and `fixture.cli`.

**File ownership.**

| Area | A | B |
| --- | --- | --- |
| `adapters/*` (existing files) | Owns | Must not edit, except `adapters/runtime-docker/egress.ts` and `model-proxy.mjs`, which B2 owns for this wave |
| `packages/runner-transport`, `apps/runner-daemon`, `packages/execution-runtime`, `registries/components/*` | Owns | Read only |
| New MCP package, `adapters/harness-fixture/*` | Owns | Read only |
| `apps/studio-web` | Only the Cockpit lines that show attached tools, if needed | Owns |
| `apps/control-plane` | Only the tool broker's controller routes, in a new file | Owns |
| `packages/github-app`, `packages/persistence`, `registries/skills` (except the `review-code` bundle's Codex binding), `packages/skills` (except A's rows and a new `acp-commands.ts`) | Read only | Owns |

## 4. Order and merge protocol

Lessons from wave 1 are folded in.

1. **Start.** Both chunks branch from `48b079d`: A on `codex/wave2-tools-protocols`, B on `claude/wave2-connections-ci`. Run `npm ci`; PR #22 added a dependency.
2. **While running.** Keep `npm run typecheck`, `npm test`, `npm run conformance` and the browser suites green. `npm test` needs a real `rg` on `PATH`. Without it three tests fail with "no eligible runner", so run `brew install ripgrep` once. Open a draft PR early. Merge `main` into your branch before asking for review, because other work landed on `main` during wave 1.
3. **Review.** The reviewer runs an independent review of each PR against its acceptance list and sends findings back. Each finding gets a fix and a test, or a written reason to leave it.
4. **Merge.** Land A first. Rebase B onto it, render A's tool evidence in the surfaces marked `TODO(wave2-merge)`, and point B3's Agents view at the final ACP verified list.
5. **Validate after both merge.** Run typecheck, `npm test`, conformance, the browser suites (`ui-flow`, `prompt-ui-flow`, `atomic-delivery-ui`, `publish-setup-ui`, `ui-preview`), `npm run demo` and the shared-remote suite. Then run one fixture task from Work to Deliver. It should call both Studio tools, use a project's execution profile, and show the CI timeline from fixture webhooks on its draft PR.

## 5. Wave 3, after the merge

| Likely owner | Work |
| --- | --- |
| Either | **The subtask scheduler**: `parentExecutionId`, snapshot, budget and child evidence. Then skills Stage D (read-only subtask through a Studio API, then the MCP tool), ACP Phase 6b, MCP Phase 4 delegation and GitHub Phase 4 (diagnose and repair with another harness). |
| Codex | MCP Phase 2 (Docker bridge, pull-runner relay, Codex and OpenCode attachment). ACP Phase 3 or the Claude Agent SDK host (decision in §6). ACP Phase 4 (Pi). Brief: [workchunk-w3a-relay-and-acp.md](workchunk-w3a-relay-and-acp.md). |
| Claude Code | GitHub Phase 5 (governed merge and queue) with Calm Slice 5. MCP Phase 3 connections in Settings → Connections. Runtime Phase 3 (direct API planning on B2's connections). Calm Slice 3 child tree. Brief: [workchunk-w3b-merge-requests-planning.md](workchunk-w3b-merge-requests-planning.md). |

## 6. Operator track

These need your machine, accounts or decisions. None blocks a chunk from starting; each one gates a live check named in a chunk.

| Item | Unblocks |
| --- | --- |
| Confirm the seed upgrades A1 proposes (OpenCode 1.19.6 and Pi 0.82.1, both already run in PR #22's D4 check) in a Docker image on your machine. | A1, A2 and B4 live checks |
| Renew the Claude login, or provide `ANTHROPIC_API_KEY` on the runner. | A4's live Claude tool run, B4 live pilot, wave 3 Claude work |
| Register a test GitHub App, run the wave 1 PAT-disabled pilot, and give B1 a tunnel or public URL for one live webhook check. | B1 live check |
| Run `scripts/github-rollback-check.ts` against a throwaway repository (remediation 3). | Closes remediation 3 |
| `live-check --run` for each harness, including the planning scenarios (remediation 2), real agents through a remote runner (7.2), and the network consent run without Docker (7.3). | Closes remediation 2, 7.2 and 7.3 |
| A live Claude run of the `review.code` and `ui.design` pilots (from wave 1). | Promotes the pilots |
| Desktop release gates: notarization and a fresh macOS account; Windows 11 and WSL2 install, upgrade, live CLIs and signing. | Desktop release |
| **Decision:** Claude over ACP (ACP Phase 3) or the Claude Agent SDK host (runtime Phase 1) first. Recommended: ACP Phase 3 first. It reuses the ACP client already built, and the Claude ACP bridge already carries one pinned Agent SDK, so you avoid two Claude SDK stacks with different pins. Build the SDK host later only for a need ACP cannot meet. | Wave 3 |
| **Decision:** the first cloud runtime target and account (remediation 7.6). | Wave 3 or later |
