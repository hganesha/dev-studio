# ACP plan: drive coding agents over the Agent Client Protocol

Two protocols are called "ACP".

- The **Agent Communication Protocol** (IBM/BeeAI) has been merged into A2A under the Linux Foundation, and active development on it has stopped. It is about separate agent services calling each other. See the appendix.
- The **Agent Client Protocol** (from Zed) is the one this plan is about. It is JSON-RPC 2.0 over stdio between a *client* (normally an editor) and a coding *agent* the client runs as a subprocess. Dev Studio plays the client role for every coding harness, so this is the protocol that matters here.

**Today Dev Studio implements neither.** This plan adds Agent Client Protocol as one generic harness integration. It sits alongside the per-harness CLI integrations, and each harness moves over to it only after a check.

## 1. What exists today

| Harness | How Dev Studio drives it | Approvals | Steering | Code |
|---|---|---|---|---|
| Claude Code | `claude -p … --output-format stream-json` plus allow/deny tool flags | No (headless: anything not allowed beforehand is refused) | Next attempt only | [harness-claude/index.ts:58](../adapters/harness-claude/index.ts:58) |
| OpenCode | `opencode run --format json` | No | Next attempt only | [harness-opencode/index.ts](../adapters/harness-opencode/index.ts) |
| Pi | `pi --mode json -p` | No | Next attempt only | [harness-pi/index.ts](../adapters/harness-pi/index.ts) |
| Codex | **App Server** (Codex's own JSON-RPC) when ≥ 0.171, otherwise `codex exec --json` | Yes | Yes | [app-server.ts](../adapters/harness-codex/app-server.ts), [harness-codex/index.ts:30](../adapters/harness-codex/index.ts:30) |
| Fixture | Scripted JSON lines over stdio | No | Yes | [harness-fixture](../adapters/harness-fixture/index.ts) |

What this costs us:
- **Four bespoke event parsers.** Each `normalize()` hand-maps one CLI's JSON lines to `AgentEvent`, and breaks when that CLI changes its output.
- **Only Codex is interactive.** Claude, OpenCode and Pi cannot ask permission or take a mid-run instruction. Their tool policy has to be decided completely before launch ([claudeToolPolicy](../adapters/harness-claude/index.ts:38)), and anything outside it fails silently.
- **Adding a harness means writing another parser** and another set of CLI flags.

What already exists and helps:
- **Every runtime can write to a running agent's stdin.** `RuntimeAdapter.writeInput` is implemented for native, Docker and remote ([contracts:625](../packages/contracts/index.ts:625), [runtime-docker:116](../adapters/runtime-docker/index.ts:116), [transport.ts:89](../adapters/runtime-remote/transport.ts:89)). This was added for the Codex App Server.
- **`CodexAppSession` already does most of the hard work for a JSON-RPC session:** request and response matching, timeouts, pending interactions, and file-change tracking. Its structure transfers almost directly.
- **The harness contract already has the right slots:** `pendingInteractions`, `respond`, `respondToApproval`, `steer` and `cancel` ([contracts:708](../packages/contracts/index.ts:708)).

## 2. The protocol in brief

Taken from agentclientprotocol.com (sources at the end). Items marked **(confirm)** were not stated on the pages that were read.

- **Transport:** JSON-RPC 2.0 over stdio, with the agent as a subprocess. Message framing over stdio **(confirm: newline-delimited JSON is expected)**. `protocolVersion` is an integer, currently `1`.
- **Lifecycle:**
  - `initialize` exchanges `clientCapabilities` / `agentCapabilities`, `clientInfo` / `agentInfo` and `authMethods`. A capability that is left out counts as unsupported.
  - `session/new` takes `{ cwd, mcpServers }`. Optional extras are `additionalDirectories` and `systemPrompt`, each gated by a capability. It returns `sessionId` and, optionally, `modes`.
  - `session/prompt` takes `{ sessionId, prompt: ContentBlock[] }` and returns `stopReason`: `end_turn`, `max_tokens`, `max_turn_requests`, `refusal` or `cancelled`.
  - `session/cancel` is a notification. The agent must then answer the open prompt with `cancelled`.
  - `session/load`, `session/resume` and `session/close` are optional and gated by capabilities.
- **Updates:** `session/update` notifications, with variants including:
  - `agent_message_chunk`, `agent_thought_chunk`
  - `tool_call` and `tool_call_update` (fields `toolCallId`, `title`, `kind`, `status`, `content` (including diffs), `locations`, `rawInput`, `rawOutput`)
  - `plan`, `current_mode_update`, `usage_update`, `notice`
- **Permissions:** the agent calls `session/request_permission` with `{ toolCall, options[] }`. Each option has a kind: `allow_once`, `allow_always`, `reject_once` or `reject_always`. The client answers `selected` with an `optionId`, or `cancelled`. The agent owns any "always" decision.
- **Client-side tools:** `fs/read_text_file`, `fs/write_text_file` and `terminal/*` are methods the agent calls *on the client*. It may only call them if the client advertised the matching capability.
- **Modes:** advertised on `session/new` and switched with `session/set_mode`. The docs say session config options are now the preferred mechanism and the mode methods will be removed **(confirm the config-options method)**. No model-selection method is documented on the pages read **(confirm)**.
- **Support for the harnesses we use:**

  | Agent | How | Notes |
  |---|---|---|
  | OpenCode | Native: `opencode acp` | |
  | Gemini CLI | Native: `gemini --acp` | Not a Dev Studio harness yet |
  | Claude | Adapter `claude-agent-acp` (built on the Claude Agent SDK) | **(confirm package name and launch command)** |
  | Codex | Adapter `codex-acp` | **(confirm)** |
  | Pi | Community adapter `pi-acp` | Third-party, **(confirm)** |

## 3. Goals and non-goals

Goals
- One generic ACP client that implements `CodingHarnessAdapter`, configured per harness: the launch command, the credential environment, and how the tool policy is translated.
- Interactive approvals and between-turn steering for Claude, OpenCode and Pi, which they do not have today.
- No loss of containment: the tool limits, runtime isolation and scope verification in force today still hold.
- Each harness moves to ACP only after passing a parity check, and can switch back to its CLI path at any time.
- Adding an agent that supports ACP, such as Gemini CLI, becomes configuration rather than a new parser.

Non-goals (for now)
- Dev Studio acting *as* an ACP agent, so an editor could start tasks in it. This is noted as a later option in §8.
- Replacing the Codex App Server. It already gives approvals, questions and steering. ACP for Codex stays optional.
- Moving the read-only planner ([plan-proposer.ts:123](../packages/planning-engine/plan-proposer.ts:123)) to ACP. It works and it is sandboxed. Revisit after phase 4.
- Resuming the provider's own session (`session/load` / `session/resume`). Agent HOME directories are scratch and per-run, so the portable checkpoint stays the way runs resume.

## 4. Design

### 4.1 Components

```
adapters/
  harness-common/jsonrpc.ts       # JsonRpcPeer: framing, id matching, timeouts, inbound requests (extracted from CodexAppSession)
  harness-acp/
    client.ts                     # AcpSession: initialize → session/new → session/prompt, updates, permissions, cancel
    adapter.ts                    # AcpHarnessAdapter extends CliHarnessAdapter; acpHarness(config) factory
    events.ts                     # session/update → AgentEvent mapping
    permissions.ts                # request_permission → policy decision or person
  harness-claude/index.ts         # adds acp: { command, args, policy } next to the CLI config
  harness-opencode/index.ts       # acp: { command: "opencode", args: ["acp"] }
  harness-pi/index.ts             # acp via pi-acp (behind a flag until verified)
  harness-fixture/acp-agent.mjs   # scripted ACP agent for conformance tests
```

`CodexAppSession` is refactored to use the shared `JsonRpcPeer`. This keeps one JSON-RPC implementation and is checked by the existing Codex tests (`tests/codex-interactions.test.ts`).

### 4.2 Choosing the integration

`HarnessCapabilities.integration` already has `preferred`, `fallback` and `active`. Each harness gets a setting, `protocol: "auto" | "acp" | "cli"`:
- `cli` keeps today's path.
- `acp` requires ACP, and preflight fails with a clear reason if it isn't available.
- `auto` uses ACP only if the adapter is installed, `initialize` agrees on `protocolVersion: 1`, and the harness is on the **verified** list from the parity check (§6, phase 3). Otherwise it uses the CLI.

The choice is recorded in the `session.started` event and in evidence, together with `agentInfo.name` / `version`. The default is `cli` until a harness passes the parity check. An environment override (`DEVSTUDIO_HARNESS_PROTOCOL=claude:acp,pi:cli`) is available for `live-check` and CI.

### 4.3 What Dev Studio offers in `initialize`

| Capability | Value | Why |
|---|---|---|
| `fs.readTextFile` / `fs.writeTextFile` | **false** | The agent reads and writes the workspace with its own tools, inside the runtime boundary (Docker, egress, read-only source for reviews). If Dev Studio served file I/O, the control plane would become a path around those boundaries. |
| `terminal` | **false** | Same reason: commands run in the agent's process, in the provisioned runtime. |
| `plan` | `{}` | Show the agent's plan live in the Cockpit. |
| `elicitation` | off in v1 | Later this can map onto the existing question interaction (`AgentInteraction kind: "question"`) that Codex already uses. |

`session/new`:
- `cwd`: the workspace path, `/workspace` in Docker, which matches what `buildArgs` gets today.
- `additionalDirectories`: none. A shared step over several repositories already lays the repositories out under one root.
- `mcpServers`: `[]` in v1; see §4.8.
- `systemPrompt`: not used. The task brief goes in as the prompt, so the rendered text matches TASK.md (see the prompt plan, §3.4).

### 4.4 The run

1. Launch the agent's ACP command through `runtimeAdapter.launch`, exactly as the CLI path does today.
2. `initialize`, then `session/new`, then `session/prompt` with one `text` block containing the brief. Add a `resource_link` to `.devstudio/TASK.md` if the agent supports it.
3. Handle `session/update` notifications and inbound `session/request_permission` requests until the prompt returns a `stopReason`.
4. `end_turn` means the work is done, and the session moves to `completed`. Any queued steering is sent first (§4.6).
5. Close: send `session/close` if supported, then close stdin. The process exits, and `collect()` runs unchanged (git diff of the workspace).
6. Other stop reasons:
   - `refusal`, `max_tokens`, `max_turn_requests` → `failed`, with the reason in the error event. `classifyFailure` sees the text.
   - `cancelled` → `cancelled` when Studio asked for it (cancel, or interrupt-and-steer). An agent that cancels its own turn → `failed` with "the agent cancelled its own turn"; the engine verifies the work and the retry policy applies. Codex App Server's `interrupted` turn status follows the same rule.

### 4.5 Mapping events

| ACP `session/update` | `AgentEvent` |
|---|---|
| `agent_message_chunk` | Buffered by `messageId`; one `message` event when the message ends (next non-chunk update or end of turn). This avoids one event per token. |
| `agent_thought_chunk` | Dropped by default, or `raw` behind a debug flag |
| `tool_call` | `tool.started` with `tool` = `kind` (`read`, `edit`, `execute`, …) and `text` = `title` |
| `tool_call_update` with status `completed` / `failed` | `tool.completed`, or `error` with tool context. `diff` content gives changed paths for the live view. |
| `plan` | `message` with `data.plan` (entries, priority, status). Proposal: add `plan.updated` to `AgentEvent.type` so the Cockpit can show a checklist. |
| `usage_update` | Attached to the next event's `data.usage`, and summed in evidence (cost when reported) |
| `notice` (warning / error) | `message` or `error` |
| `current_mode_update`, `available_commands_update`, others | `raw` |

### 4.6 Permissions, steering, cancel

**Permissions** are where ACP changes the security model, so this part is policy-first:

1. Each harness's existing tool policy becomes a neutral rule set: allowed kinds, a shell prefix allowlist, denied kinds. For Claude that is `claudeToolPolicy`. On native runs the shell is limited to `SAFE_SHELL` plus the verify-command prefixes; in Docker the shell is open; web access is denied.
2. When `session/request_permission` arrives, map `toolCall.kind` and `rawInput` (`execute` → the command, `edit` / `delete` / `move` → paths) to a decision:
   - **allowed by policy** → `allow_once`
   - **denied by policy** → `reject_once`
   - **neither**: if a person may answer (the harness declares `supports.approvals` and the run is not a read-only review), raise an `AgentInteraction` of kind `approval`. This reuses the Cockpit approval UI that Codex already has. Otherwise `reject_once`, recorded with the rule "no one can answer".
3. Never select `allow_always` / `reject_always`. The agent would store and scope those itself, beyond our policy.
4. Answer every pending request with `cancelled` on cancel, as the spec requires, after sending `session/cancel` to the root and every cancellable child. A `cancelled` reply that arrives first reads as one rejected tool call.
5. Record every decision in evidence: tool call, rule matched, who decided.

**Caveat: an agent only asks about what its own mode tells it to ask about.** If an adapter starts in a permissive mode, most actions never reach us. So:
- Select the most restrictive working mode with `session/set_mode` or config options, and verify per adapter (§6, phase 3) that our denials actually stop the action.
- Where an adapter reads its harness's settings files (for example the Claude adapter reading Claude settings in the scratch HOME or project), also write the same allow/deny lists there **(confirm per adapter)**. Then the agent's own checks and ours agree.
- The boundaries that don't depend on the agent stay as they are: Docker and egress, the native read-only sandbox for reviews, and scope verification after the run. ACP permissions add a check on top of them and replace none of them.

**Steering** (`supports.steer: true` for ACP harnesses):
- Default: queue the instruction and send it as a new `session/prompt` in the same session after `end_turn`, before closing. The agent keeps its context; today the instruction would wait for a whole new attempt.
- "Interrupt and steer" (an explicit option in the Cockpit): `session/cancel`, wait for `cancelled`, then prompt with the instruction. Work done so far stays in the workspace. The wait is bounded by the cancel grace period; an agent that does not end its turn in time fails the attempt and its process is terminated.

**Cancel:** `session/cancel`, then the existing `runtimeAdapter.terminate` after a grace period if the process does not exit.

### 4.7 Credentials and installation

- **Credentials:** brokered exactly as today. The same `credentialEnv` and `credentialFiles` per harness, the same scratch HOME, and the Docker model proxy. If `authMethods` is not empty and `session/new` fails with `auth_required`, preflight fails with "sign in to <harness> on this runner". Dev Studio never calls `authenticate` interactively.
- **Installation:** the ACP adapter becomes part of each harness component in [03-harnesses.yaml](../registries/components/03-harnesses.yaml). Its Docker layer installs the adapter beside the CLI, pinned to a version. Preflight adds a probe, `<harness>.acp`, that runs `initialize` and reports `agentInfo` and the protocol version. OpenCode needs no extra package.

### 4.8 Dev Studio tools for the agent (later phase)

The context bundle lists `allowedCapabilities` (`package.report_blocker`, `environment.expand`, `decision.record`, …), but today agents only *read* about them in the brief. `session/new.mcpServers` can attach a small stdio MCP server, `devstudio-mcp`, that implements them against the control plane, scoped to the execution's lease and fencing token. This works for every ACP harness at once, and the `mcp` flag is already in the capability matrix. It is a separate phase because it adds a new trust surface: the agent calls back into the platform.

### 4.9 Subagents

The question is whether a harness (Claude, Codex) can run subagents, give them their own environment, and get their feedback back into Dev Studio. There are two kinds of subagent, and they need different answers.

**Today:**
- The read-only planner explicitly denies Claude's `Task` tool ([plan-proposer.ts:128](../packages/planning-engine/plan-proposer.ts:128)).
- For dispatched work, `Task` is neither allowed nor denied by [claudeToolPolicy](../adapters/harness-claude/index.ts:38). Whether a headless run can spawn subagents therefore depends on Claude's defaults **(confirm)**.
- If subagents do run, their messages and tool calls are flattened into the parent's stream by `normalize()`. Nothing records which subagent did what, and evidence has no notion of a subagent.

**Kind A: the harness's own subagents (same process, same environment).** Claude's `Task` tool, and Codex's equivalent where it has one. They share the parent's workspace, runtime and credentials, so they cannot have their own environment. What Dev Studio can do is **see, attribute and limit** them:
- **Capture:**
  - Over ACP, advertise the client `subagents` capability and map `subagent_update` / `session_message*` updates **(confirm their shapes)** to `AgentEvent`s with `data.subagent: { id, name, parentToolCallId }`.
  - On the Claude CLI path, use the parent tool-use reference that stream-json puts on nested messages **(confirm field)**.
- **Show:** in the Cockpit, the run becomes a tree (parent, then subagents), each with its messages, tool calls, and token and cost usage. Evidence gets one summary entry per subagent: what it was asked to do, what it returned, and which files its tool calls touched.
- **Policy:** their tool calls come through the same `session/request_permission` path, because they run in the same process, so §4.6 applies to them unchanged.
- **Limits:** a new work-package setting `execution.subagents: "off" | "observe" | "allow"`, plus a maximum count. `off` denies the `Task` tool.

**Kind B: Dev Studio subtasks (each in its own environment).** This is what gives a subagent its own environment. Instead of starting a subagent inside the harness, the agent asks Dev Studio to start one through the `devstudio-mcp` server (§4.8). Dev Studio then runs it like any other work: compiled environment, workspace, lease, chosen harness, verification and evidence.

| MCP tool | What Dev Studio does |
|---|---|
| `subtask.start({ title, objective, writable?, readOnly?, harness? })` | Checks policy (below), then creates a child execution with `parentExecutionId`. Its workspace is the parent's baseline with the parent's **current diff applied**, so the child sees work in progress. The environment is compiled from the same profile. The child can use another harness, for example a cheap model for research, or Codex for a second opinion. Returns a `subtaskId` without waiting. |
| `subtask.status({ subtaskId })` / `subtask.wait({ subtaskId, timeoutSec })` | State, latest message, and the result once finished |
| `subtask.result({ subtaskId })` | Final summary, structured findings (the report format reviews already use), changed files, diff, and verification outcome |
| `subtask.apply({ subtaskId })` | Applies the child's diff to the parent workspace, with the same conflict check the checkpoint restore uses. The parent stays responsible for the final change. |
| `subtask.cancel({ subtaskId })` | Cancels the child and releases its lease |

Policy for subtasks:
- A child's writable scope must be a **subset of the parent's**. A child with `readOnly` (research or review) gets the read-only source runtime that reviews already use.
- One level deep only: children cannot start subtasks of their own.
- A per-package cap on concurrent and total subtasks, counted against the parent's budget and runner capacity.
- Within those limits, a subtask starts automatically. Beyond them, a person approves it through a Cockpit approval interaction.
- A child's diff never goes to integration on its own. It reaches the delivery only through the parent's `subtask.apply` and the parent's verification. Plan approval therefore still covers everything that ships.

Kind B works on any harness that can use MCP (Claude, Codex, OpenCode; Pi has no MCP today), with or without ACP. On the CLI path, the MCP server is passed with each CLI's own MCP config flag. ACP only makes attaching it the same for every harness.

**Feedback into Dev Studio (both kinds).** `devstudio-mcp` also gets small reporting tools that the parent agent, or a subagent, calls instead of burying information in chat text:
- `decision.record({ summary, rationale })`
- `package.report_blocker({ reason, needs })`
- `feedback.submit({ about: "brief" | "environment" | "scope" | "plan", text })`

Each becomes a ledger event tied to the execution, and to the subagent when there is one. These show on the initiative and in evidence. `feedback.submit` about the brief or plan is a direct input to the prompt tuning loop in [prompt-plan.md](prompt-plan.md).

New contract fields: `ExecutionAttempt.parentExecutionId`, `ExecutionAttempt.subagents[]` (a per-subagent summary for kind A), and ledger events `subtask.requested|started|completed|applied`, `agent.feedback`.

## 5. Testing

- **Fixture ACP agent** (`adapters/harness-fixture/acp-agent.mjs`). A scripted agent, driven by the work package's fixture block like today's fixture, that exercises:
  - message chunks and a plan
  - tool calls with diffs
  - a permission request that is allowed, one that is rejected, and one that goes to a person
  - a refusal, `max_tokens`, cancel mid-turn, and steering between turns
- **Conformance** ([adapters.conformance.ts](../conformance/adapters.conformance.ts)): `harness:<id>@acp` implements `CodingHarnessAdapter`; events normalise correctly; a capability that is not advertised is not used.
- **Policy tests:** for each harness's rule set, a table of `request_permission` inputs and expected decisions, including attempts to get around the shell allowlist. These are the same cases as `tests/claude-tool-policy.test.ts`.
- **Parity check** (`npm run live-check -- --harness claude --protocol acp --run`): the existing scenarios, plus "a denied command is not executed" and "a web fetch is refused on native". Passing it puts a harness on the verified list for `auto`.

## 6. Delivery phases

**Phase 0: shared JSON-RPC peer.**
Extract `JsonRpcPeer` from `CodexAppSession` and move Codex onto it.
*Done when:* the Codex interaction tests and conformance pass unchanged.

**Phase 1: ACP client against the fixture.**
`AcpSession`, `AcpHarnessAdapter`, event mapping, permission handling with an allow/deny rule set, cancel, steering between turns. Fixture ACP agent and conformance tests.
*Done when:* the node-service demo runs end to end on the fixture ACP agent (native and Docker), including one approval answered in the Cockpit and one steer between turns.

**Phase 2: OpenCode over ACP** (native `opencode acp`, nothing extra to install).
Preflight probe, installation in the harness component, the protocol setting.
*Done when:* `live-check --harness opencode --protocol acp --run` passes, and the session line and evidence show `ACP v1 · opencode <version>`.

**Phase 3: Claude over ACP** (adapter), with the parity check.
Translate `claudeToolPolicy` into the rule set plus the adapter's settings and mode.
*Done when:* the parity check passes on native and Docker, including the denial scenarios. Claude is then added to the verified list, so `auto` picks ACP for it.

**Phase 4: Pi over ACP** (community `pi-acp`), behind `protocol: acp` until it is verified.
This replaces the OS-sandbox-only containment in the planner question later, not now.
*Done when:* the parity check passes, or the gaps are recorded as limitations in Governance.

**Phase 5: Dev Studio tools over MCP and optional extras.**
`devstudio-mcp` for `environment.expand` / `report_blocker`; elicitation mapped to questions; `plan.updated` UI; optionally Gemini CLI as a new harness.
*Done when:* an agent's expansion request arrives through MCP, creates environment revision 2, and the run continues, as it does today with the fixture.

**Phase 6: subagents (§4.9).**
- *6a, observe the harness's own subagents.* Attributed events, the Cockpit tree, evidence summaries, and the `execution.subagents` setting. This can start on the Claude CLI path before ACP.
- *6b, Dev Studio subtasks.* The `subtask.*` and feedback MCP tools, child executions with their own environment, the scope-subset policy, `subtask.apply`.

*Done when:*
- The fixture ACP agent starts two of its own subagents, and the Cockpit shows them as separate branches.
- A real Claude run starts a read-only research subtask on another harness, waits for it, and receives its findings. The subtask has its own environment and lease in evidence, and is limited to the parent's scope.
- A `feedback.submit` appears on the initiative.

## 7. Risks

| Risk | Mitigation |
|---|---|
| An adapter runs actions without asking, so our policy never sees them | Restrictive mode plus mirrored settings, a parity check with denial scenarios before `auto` may choose ACP, and runtime isolation and scope verification still apply |
| Adapter packages are third-party and move fast (Pi's is a community project) | Pinned in the harness component, version probe in preflight, the protocol setting falls back to CLI, and evidence records the adapter version |
| Protocol churn (modes being replaced by config options) | Isolate it in `client.ts`, check `protocolVersion`, and gate every optional feature on its advertised capability |
| Message chunks flood the event ledger | Buffer by `messageId` (§4.5) |
| Long-lived interactive sessions hold runner slots while waiting for a person | Same approval timeout as Codex; on timeout reject, and the agent continues or ends its turn |
| Subtasks multiply cost and runner usage | One level deep only, caps per package counted against the parent's budget and capacity, approval beyond the caps |
| A subtask's change bypasses review | A child's diff reaches delivery only through `subtask.apply` and the parent's own verification. There is no separate integration path. |
| Remote runners: the session lives on the control plane while stdin is relayed | Already works for the Codex App Server through `writeInput`. Add a latency test with a remote runner in phase 1 |

## 8. Open questions

1. **Model and effort selection** (remediation plan §4). Does ACP's config options mechanism expose model choice for the Claude and Codex adapters? If it does, it is the one place to pass the tier for every ACP harness. If not, each harness keeps its own setting.
2. **Should `auto` be the default once a harness is verified,** or should a person opt in per runner pool?
3. **Subtasks vs. planned packages:** should a subtask that turns out to be substantial be promoted into a planned work package after the fact, with its own approval? Or is the parent-only path enough?
4. **Dev Studio as an ACP agent:** an `devstudio acp` command that lets Zed or JetBrains start and steer a task (the planner, then the cockpit) from the editor. This is useful for developers and independent of everything above. Decide after phase 3.

## Appendix: Agent Communication Protocol / A2A

IBM's Agent Communication Protocol merged into **A2A** in August 2025 and is no longer developed. A2A covers *independent agent services calling each other*: an agent card at `/.well-known/agent-card.json`, tasks with states (submitted, working, input-required, completed, failed, canceled), messages, artifacts and streaming.

Dev Studio does not implement it. If another agent system ever needs to hand work to Dev Studio, the mapping is straightforward:
- initiatives and executions → tasks
- pending interactions → `input-required`
- evidence and change sets → artifacts
- the existing event stream → streaming

It would be a new route group behind the same identity checks as `/api`. Nothing needs this today, so it is not in the phases above.

## Sources

- [ACP introduction](https://agentclientprotocol.com/overview/introduction)
- Protocol pages: [overview](https://agentclientprotocol.com/protocol/overview), [initialization](https://agentclientprotocol.com/protocol/initialization), [session setup](https://agentclientprotocol.com/protocol/session-setup), [prompt turn](https://agentclientprotocol.com/protocol/prompt-turn), [tool calls](https://agentclientprotocol.com/protocol/tool-calls), [session modes](https://agentclientprotocol.com/protocol/session-modes), [file system](https://agentclientprotocol.com/protocol/file-system), [terminals](https://agentclientprotocol.com/protocol/terminals), [agent plan](https://agentclientprotocol.com/protocol/agent-plan)
- [Supported agents](https://agentclientprotocol.com/get-started/agents) and [registry](https://agentclientprotocol.com/get-started/registry)
- [Zed: Agent Client Protocol](https://zed.dev/acp)
- [IBM ACP repository (now part of A2A)](https://github.com/i-am-bee/acp) and [LF AI & Data on the merger](https://lfaidata.foundation/?p=7689)
