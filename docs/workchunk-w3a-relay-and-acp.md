# Workchunk wave 3 A: tool relay and Claude and Pi over ACP

Wave 3 · Branch `codex/wave3-relay-acp` from `main` at `499a22f` · Plan overview: [wave2-workchunks.md §5](wave2-workchunks.md#5-wave-3-after-the-merge) · Runs alongside [workchunk-w3b-merge-requests-planning.md](workchunk-w3b-merge-requests-planning.md), whose "Shared with chunk A" table settles the shared files

Studio tools work only on native runs with `fixture.cli` and `claude.cli` today. This chunk carries them to Docker and pull runners, and attaches them to Codex, OpenCode and every ACP session. It then puts Claude on ACP behind the parity check, and Pi behind `protocol: acp`. A second chunk (Claude Code) works on the control plane and Studio views at the same time: governed merge, connections and request tools, direct API planning, and the child-task tree. So this chunk stays out of Settings, Work, Plan, Run and Review views, and records the data those views will show.

This brief assumes Claude goes over ACP first, as the operator decision in [wave2-workchunks.md §6](wave2-workchunks.md#6-operator-track) recommends. If the operator chooses the Claude Agent SDK host instead, A4 becomes runtime Phase 1 ([runtime-expansion-plan.md](runtime-expansion-plan.md)) and the rest of the brief stands.

Read first:
- [core-mcp-plan.md](core-mcp-plan.md): "Attachment and call handling", "Runtime and harness wiring", and Phase 2 of "Implementation sequence and checks"
- [acp-plan.md](acp-plan.md) §§4.2–4.7, §5, and Phases 3 and 4
- [skill-acp-alignment-plan.md](skill-acp-alignment-plan.md) §2 "First bindings by harness" and Stage C
- [workchunk-w2a-tools-and-protocols.md](workchunk-w2a-tools-and-protocols.md), for what wave 2 built
- The model broker from PR #28: `adapters/runtime-docker/egress.ts`, `model-proxy.mjs` and `modelBrokerRoute` in `adapters/runtime-docker/index.ts`. It is the pattern for an attempt-private service the container reaches on its internal network.

## Where wave 2 left things

| Piece | Today | File |
| --- | --- | --- |
| Stdio server | `devstudio-mcp.mjs` relays `list` and `call` over an ACL-private Unix socket (a named pipe on Windows), using `DEVSTUDIO_TOOL_SOCKET` and a per-attempt `DEVSTUDIO_TOOL_TICKET`. | `packages/studio-tools/devstudio-mcp.mjs` |
| Channel and broker | `openStudioTools` opens the socket on the controller host. `StudioToolBroker` checks manifest, lease, fence, runtime and scope on every call. | `packages/studio-tools/broker.ts` |
| Where tools may attach | `compileToolManifest` blocks a required tool unless `runtime === "native"` and the integration is `fixture.cli` or `claude.cli`. | `packages/studio-tools/registry.ts` |
| Attaching | The engine adds `--studio-mcp-config` for the fixture and calls `attachClaudeTools` for Claude. Remote launches (`remoteHarness`, run by the runner's `launch` job) get no tools. | `packages/workflow-runtime/engine.ts`, the `wave2-A` hunk after `harness.prepare`; `apps/runner-daemon/src/worker.ts` |
| ACP sessions | `session/new` always sends `mcpServers: []`. The fixture ACP agent rejects anything else. | `adapters/harness-acp/client.ts`, `adapters/harness-fixture/acp-agent.mjs` |
| ACP harnesses | `ACP_VERIFIED_HARNESSES = ["fixture", "opencode"]`. `claude.acp` is a "planned" label. There is no `pi.acp`. | `adapters/harness-common/registry.ts`, `packages/contracts/index.ts` (`integrationLabels`) |
| Pull runners | Job format `RUNNER_JOB_VERSION = 2`. A runner is lost after `RUNNER_LOSS_MS`, but nothing emits an event for it. | `packages/runner-transport/jobs.ts` |

## Ownership

| You own | You may touch lightly | Do not touch |
| --- | --- | --- |
| `adapters/*`, including `runtime-docker/egress.ts` and `model-proxy.mjs`<br>`packages/runner-transport/`<br>`apps/runner-daemon/`<br>`packages/execution-runtime/`<br>`registries/components/`<br>`conformance/`<br>`adapters/harness-fixture/*`<br>`scripts/live-check.ts`<br>In `packages/studio-tools/`: `devstudio-mcp.mjs`, `openStudioTools` and the channel code in `broker.ts`, the runtime and integration gate in `compileToolManifest`, and new relay files | `packages/contracts/index.ts`: only the fields listed under "Contract" below<br>`packages/workflow-runtime/engine.ts`: hunks marked `// wave3-A`<br>`packages/skills/discovery.ts`: the `claude.acp` and `pi.acp` rows<br>`apps/control-plane/src/access.ts`: the runner path allowlist, for the new tool route only<br>One new controller route file for runner tool calls | `apps/studio-web`, including `toolWords.ts` (see "Merge notes")<br>The rest of `apps/control-plane`, including `model-connections.ts` and `scope.ts`<br>`TOOL_REGISTRY` entries, `packages/studio-tools/handlers.ts`, and the one `// wave3-B` dispatch hook in `broker.ts` (chunk B adds request tools there)<br>`packages/github-app`, `packages/persistence`, `packages/planning-engine`<br>`registries/skills` and the rest of `packages/skills` |

## Contract

Add only these, and list each in the PR:
- **Integration IDs.** Add `pi.acp` to `integrationLabels`. Change the `claude.acp` label from "planned" once A4 lands.
- **Where tools attach.** Export one table from `packages/studio-tools/registry.ts`, for example `STUDIO_TOOL_ATTACHMENTS: Record<HarnessIntegrationId, RuntimeKind[]>`. It replaces the hard-coded check in `compileToolManifest`. The Run view's wording reads it at merge.
- **Relay evidence.** `ExecutionAttempt.tools.attached[]` gains `relay?: "docker" | "runner"`. Leave it out on native runs, so old records read the same.
- **Runner job.** `RUNNER_JOB_VERSION` becomes 3. The job carries the non-secret manifest (tool IDs, schema digests, manifest digest), never the ticket or a socket path.
- **Child events (A4).** Attribute events from a harness's own subagents, for example `AgentEvent.child?: { id: string; label?: string; parentToolCallId?: string }`. Confirm the name with the reviewer before the other chunk builds its tree view on it.
- **Runner loss (A6).** A `runner.lost` ledger event with the runner ID and the executions it held.

## Tasks

A suggested order: A1 and A3 first, since they stand alone. Then A2, which reuses A1's in-container bridge. Then A4, then A5, which reuses A4's parity check. A6 runs alongside A1 and A2.

### A1. Docker relay (MCP Phase 2)

1. **Bridge in the image.** Install a pinned `devstudio-mcp` in the harness image layer, in the same way the harness CLIs are installed. Keep the source in `packages/studio-tools`. The image copy must match its digest, and preflight checks that.
2. **A channel the container can reach and nothing else can.** The agent container runs on an `--internal` network with no route to the host. Choose one, and record the reason in the PR:
   - **Bind-mount the attempt's socket directory** into the container read-only, so the bridge uses the same Unix socket and ticket as on native runs. This is simplest. Confirm it works on Linux Docker and on Docker Desktop for macOS, where host sockets cross a VM boundary.
   - **A relay sidecar on the internal network**, following the model proxy from PR #28: a container that the agent reaches by name, and that forwards only `POST /mcp` with the ticket to the controller's channel. Use the same hardening: a fixed non-root user, a private temporary directory, and secrets read once and deleted from the host.

   Either way:
   - The channel is per attempt. No other container, attempt or host user can reach it.
   - The ticket stays bound to the attempt's manifest. An agent that reads it from its own environment gains nothing beyond its own grants.
   - Teardown on cancel, finish or runner loss closes the channel before the container is removed.
3. **Attach in the container.** Generate the MCP configuration with container paths, under the attempt's scratch home, outside the delivered workspace. Probe it from inside the container with a real `initialize` and `tools/list`, as the native probe does.
4. **Open the gate.** Add `docker` to `STUDIO_TOOL_ATTACHMENTS` for each integration that passes.

**Done when:**
- The fixture coding run and a fixture read-only review both call both tools on Docker, with `relay: "docker"` on the attempt.
- The channel refuses calls from another attempt's container, from the host without the ticket, after cancel, and after the lease is superseded.
- `docker inspect` of the agent container shows no ticket or socket path in its command line or labels, and the delivered diff has no MCP configuration.
- The same tests pass on Linux and on Docker Desktop for macOS, or the PR says which one ran and why the other could not.
- New test: `tests/studio-tools-relay.test.ts`, with the Docker cases behind `DEVSTUDIO_TEST_DOCKER=1`.

### A2. Pull-runner relay (MCP Phase 2)

1. **Job.** Raise `RUNNER_JOB_VERSION` to 3 and send the non-secret manifest with the job. A runner that reports version 2 blocks a required tool before the first turn, with "upgrade the runner to use Studio tools". Optional tools are dropped there, and the step runs without them.
2. **Runner side.** The worker starts `devstudio-mcp` (natively, or inside its Docker runtime through A1's path) with a runner-local channel. It forwards each call over its existing authenticated connection to a new route, for example `POST /api/runners/:id/tools/:executionId`. The route lives in one new controller file and is added to the runner path allowlist in `access.ts`.
3. **Controller side.** The route authorizes the exact runner, job, execution, lease and fence, then hands the call to the same `StudioToolBroker` the native path uses. It accepts no callback address, command or route from the runner.
4. **Attach on remote launches.** Remote launches are prepared on the runner today (`remoteHarness`), so the worker applies the same attachment: `--mcp-config` for Claude, the fixture flag, A3's Codex and OpenCode configuration, and ACP `mcpServers`.

**Done when:**
- A fixture run on a pull runner calls both tools, with `relay: "runner"` on the attempt and the invocations recorded by the controller.
- A version 2 runner blocks a required tool with the upgrade reason, and runs a step whose tools are all optional.
- A call naming another runner, another job or a stale fence is refused and recorded.
- No runner credential or ticket appears in job payloads, logs or evidence.

### A3. Codex, OpenCode and ACP attachment (MCP Phase 2, and ACP Phase 5's attach step)

1. **Codex App Server, then exec.**
   - Write the Studio server into the scratch `CODEX_HOME` configuration, with only Studio's server, an allowlist of the manifest's tool names, and startup and call timeouts. Confirm the keys against the pinned Codex version.
   - Where the installed App Server reports MCP server status, use it as the catalog probe. Otherwise probe the bridge directly before the turn.
   - Keep MCP elicitation off. It is an interaction setting, separate from tool access.
   - Qualify `codex.exec` on its own. Do not assume it behaves like App Server.
2. **OpenCode, CLI and ACP.** Add Studio's server to the `OPENCODE_CONFIG_CONTENT` the adapters already build, as a local server. Prove that project and user configuration cannot add another server. Project configuration is already disabled; test that it stays disabled.
3. **ACP sessions.**
   - Pass Studio's stdio server in `session/new.mcpServers` when the agent advertises MCP support in `initialize`. Otherwise send `[]`, as today.
   - Teach the fixture ACP agent to accept the server, list the tools and call both.
   - This covers `fixture.acp` and `opencode.acp` now, and A4 and A5 later.
4. **Gate.** Add each integration that passes to `STUDIO_TOOL_ATTACHMENTS`. An integration that is not in the table still blocks required tools with its reason.

**Done when:**
- Fixture ACP, and gated Codex and OpenCode runs, discover and call both tools. Each gated run skips with a reason where its binary is missing.
- The effective catalog in each case holds only Studio's server. A planted repository or user MCP configuration is ignored, and a test proves it.
- `tests/codex-interactions.test.ts`, `tests/acp-opencode.test.ts` and the wave 2 tool tests pass unchanged.
- The PR records one real Codex run and one real OpenCode run that call a tool, with versions.

### A4. Claude over ACP (ACP Phase 3, skills Stage C for Claude)

1. **Install.** Pin `@agentclientprotocol/claude-agent-acp` in the Claude harness component, with a Docker layer beside the CLI and a native probe. Confirm the package name, its executable, its Node requirement and the Agent SDK it carries, and record them in the PR.
2. **Adapter.**
   - Add `claude.acp` to `acpConfigs` with a probe that runs `initialize`.
   - Translate `claudeToolPolicy` into the ACP rule set.
   - Select the most restrictive mode the bridge offers, and mirror the same allow and deny lists into the scratch home's Claude settings, so the bridge's own checks and Studio's agree.
3. **Credentials.** Reuse Claude's credential handling as it is, including the model broker. Prove the bridge honours `ANTHROPIC_BASE_URL` on a brokered Docker run, so the connection's key is used and the runner's key is not.
4. **Tools.** Attach Studio's server through A3's `mcpServers` path.
5. **Skills.** Add the `claude.acp` discovery row. Use the bridge's skill metadata to tell the staged skill apart from other commands. A plain command with a skill's name is not that skill.
6. **Child observation (ACP Phase 6a).**
   - Attribute events from Claude's own subagents with the child field from "Contract".
   - Drain late child updates before the session closes.
   - When child events are missing, say so in evidence instead of inventing a tree.
   - The other chunk draws the tree.
7. **Parity check.** Extend `live-check --protocol acp` with "a denied command is not executed" and "a web fetch is refused on native". Run it on native and Docker. Add `claude` to `ACP_VERIFIED_HARNESSES` only when it passes on the operator's machine. Until then `protocol: acp` on Claude fails preflight with the reason, and `auto` keeps the CLI.

**Done when:**
- Conformance passes a gated `harness:claude@acp` entry.
- The policy table tests cover the same cases as `tests/claude-tool-policy.test.ts`, as ACP permission requests.
- A forced `claude.acp` on a runner without the bridge fails before the first model turn.
- The attempt and the session line name `claude.acp` and the bridge version.
- The PR records the parity run on native and Docker, or lists it for the operator if the Claude login is unavailable.
- New test: `tests/acp-claude.test.ts`.

### A5. Pi over ACP (ACP Phase 4, skills Stage C for Pi)

1. **Bridge.** Choose a maintained, pinned bridge. `@openma/pi-acp` is the current candidate; confirm that it supports the Pi release in the seed and the Node version in Pi's private install. Install it beside Pi in the Docker layer.
2. **Adapter.** Add `pi.acp` with a probe, the permission rules and the Pi skill form `/skill:name` in a `pi.acp` discovery row. Keep it behind `protocol: acp`. Do not add Pi to the verified list in this chunk unless the parity check passes.
3. **Tools.** Attach Studio's server only if the bridge advertises MCP support and passes A3's tests. Otherwise required tools block on `pi.acp` with the reason.
4. **Gaps.** Record each parity gap in the adapter's `limitations`, which Governance already shows.

**Done when:**
- A gated `harness:pi@acp` conformance entry runs where the bridge exists, and skips with a reason elsewhere.
- The PR records a parity run, or the list of gaps and why.

### A6. Teardown and runner loss (MCP Phase 2 exit checks)

1. **Runner loss.** When a runner passes `RUNNER_LOSS_MS`, emit `runner.lost` with the executions it held. Close their tool channels and refuse further calls from them.
2. **Restart.** On controller restart, open no channel for an attempt that was running. Its tickets are dead.
3. **Crossing scope.** Retries, two attempts of one package at once, cancel and restart must not let one attempt's channel or ticket serve another.

**Done when** each case above has a test in `tests/studio-tools-relay.test.ts` or `tests/studio-tools-broker.test.ts`, and the existing lease and runner tests pass unchanged.

## Out of scope for this chunk

- The subtask scheduler and Studio subtasks (ACP Phase 6b, skills Stages D and E). It is listed for either owner in the overview, and gets its own brief.
- Request tools (`package.report_blocker`, `environment.request_expansion` and others), connectors and Settings → Connections (MCP Phase 3). The other chunk owns them.
- Elicitation mapped to questions, and the `plan.updated` UI.
- Any Studio view, including the tool wording in Run and the child tree.
- Moving the read-only planner to ACP.

## Merge notes

At merge, the reviewer will:
- point `TOOL_INTEGRATIONS` in `apps/studio-web/src/toolWords.ts` at `STUDIO_TOOL_ATTACHMENTS`
- rewrite the "Docker and pull runners get a relay in a later release" text in `toolReasonWords`
- render `relay` in the Tools disclosure

List anything else the views need in the PR.

## Handoff

- Open a draft PR early. Keep `npm run typecheck`, `npm test` (with `rg` on `PATH`) and `npm run conformance` green, plus the browser suites if you touch anything they load.
- Merge `main` into the branch before asking for review.
- In the PR description, list:
  - every new contract field
  - how old plans, old jobs and version 2 runners behave
  - each "confirm" item above, and the upstream doc or binary that settled it
  - each live run, with its versions and the runner it used
  - each check left for the operator, and what it needs (a Claude login, a Linux Docker host, a pull runner)
- End with a table of the acceptance items above and the test that proves each one.
