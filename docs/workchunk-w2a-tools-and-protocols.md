# Workchunk wave 2 A: Studio tools and real-harness protocols

Wave 2 · Branch `codex/wave2-tools-protocols` from `main` at `48b079d` · Overview and merge protocol: [wave2-workchunks.md](wave2-workchunks.md)

Take ACP past the fixture with OpenCode as the first real agent. Match ACP command lists against locked skills. Give Codex App Server its native skill and review bindings. Ship the first Studio tool path: a typed broker and a stdio MCP server that the fixture and Claude call on native runs. Chunk B works on the control plane and Studio surfaces at the same time, so this chunk stays out of Settings, Work, Plan and Review views.

Read first:
- [acp-plan.md](acp-plan.md) §§4–6 and Phase 2
- [core-mcp-plan.md](core-mcp-plan.md): “Architecture and ownership”, “Attachment and call handling”, “Runtime and harness wiring”, and Phase 1 of “Implementation sequence and checks”
- [skill-acp-alignment-plan.md](skill-acp-alignment-plan.md) §5, the rest of Stage A and Stage B
- [harness-skills-catalog.md](harness-skills-catalog.md) §6 for `review.code`
- [desktop-harness-execution.md](desktop-harness-execution.md) for the CLI versions PR #22 ran

## Ownership

| You own | You may touch lightly | Do not touch |
| --- | --- | --- |
| Existing files in `adapters/*`, except `adapters/runtime-docker/egress.ts` and `model-proxy.mjs`<br>`packages/runner-transport/`<br>`apps/runner-daemon/`<br>`packages/execution-runtime/`<br>`registries/components/`<br>`conformance/`<br>`adapters/harness-fixture/*`<br>New: the MCP package (for example `packages/studio-tools/`), `packages/skills/acp-commands.ts`, and one new controller route file for the broker | `packages/contracts/index.ts`: only the fields listed in [wave2-workchunks.md §3](wave2-workchunks.md#3-contract-agreed-before-both-chunks-start)<br>`packages/workflow-runtime/engine.ts`: hunks marked `// wave2-A`<br>`packages/skills/discovery.ts`: the `*.acp` and `codex.*` rows<br>`registries/skills/bundles/review-code/bundle.yaml`: the Codex binding only<br>`Cockpit.tsx`: one line for attached tools, if needed | `apps/studio-web` beyond that line<br>`apps/control-plane` beyond the broker route file<br>`packages/github-app`, `packages/persistence`, `apps/control-plane/src/scope.ts`<br>The rest of `registries/skills` and `packages/skills`<br>The two Docker egress files, which chunk B owns this wave |

## Tasks

A suggested order is A1, A4, A2, A3. A2 needs A1. A3 and A4 stand alone.

### A1. Seeds, ACP beyond the fixture, and OpenCode over ACP (ACP Phase 2)

1. **Seeds.** Propose upgrades in `03-harnesses.yaml` to the versions PR #22's D4 check ran:
   - OpenCode 1.19.6. ACP with skills needs a version later than 1.0.190.
   - Pi 0.82.1.

   Mark each new version `(operator to confirm in Docker)` in the PR. Keep the old pins installable for saved plans that lock them.
2. **Generalize the fixture-only paths.** Replace the `fixture.acp` special cases in four places:
   - `adapters/harness-common/registry.ts:64`, the `harness !== "fixture"` check
   - `packages/workflow-runtime/engine.ts:536`
   - `apps/runner-daemon/src/worker.ts:139`
   - `packages/runner-transport/integration-probes.ts`

   Use one named, exported list of harnesses verified for ACP, plus a per-harness ACP launch config. Chunk B's Agents view reads that list.
3. **OpenCode over ACP.**
   - Add an `acpHarness` config that launches `opencode acp`.
   - Add an `opencode.acp` probe that runs `initialize`.
   - Install it in the Docker layer.
   - Map OpenCode's permission and stop reasons per ACP plan §4.
   - Add `--protocol cli|acp|auto` to `scripts/live-check.ts`.
   - Add OpenCode to the verified list only when its gated live test passes on your machine. Until then, `protocol: acp` on OpenCode fails preflight with the reason.
4. **OpenCode model tiers** (remediation item 4). OpenCode ignores the resolved tier today and reads only `DEVSTUDIO_OPENCODE_MODEL` (`harness-opencode/index.ts:18`). Pass the tier's model through on both the CLI and ACP paths. Keep the environment variable as an operator override.

**Done when:**
- Fixture ACP behaves exactly as before, and conformance still passes `harness:fixture@acp`.
- A gated `harness:opencode@acp` conformance entry and `tests/acp-opencode.test.ts` run where the binary exists and skip with a reason elsewhere.
- A forced `opencode.acp` on a runner without it fails before the first model turn.
- The attempt and session line name `opencode.acp`.
- The PR records a live `live-check --protocol acp` run on OpenCode, or says why it could not run.

### A2. Skills over ACP (alignment Stage B)

1. **Match the command inventory.** ACP sends `available_commands_update`, which already lands on `ExecutionAttempt.availableCommands`. Match each advertised command against the locked skill bindings in a new `packages/skills/acp-commands.ts`. Record the `advertised` fact from that match. Advertising is not proof that a skill is real: a plain command whose name matches a skill is not that skill.
2. **Fixture cases** in `adapters/harness-fixture/acp-agent.mjs`, driven by the work package's fixture block:
   - a command posing as a skill
   - two commands that collide on one name
   - a list that rotates mid-session, and one that revokes the skill
   - a staged copy with the wrong digest or path
   - a fallback to the brief for a `brief-fallback-allowed` skill
3. **OpenCode discovery.** Add the `opencode.acp` row to the discovery table once you confirm OpenCode's skill directory against its documentation, and record the source. Until then OpenCode uses the task brief.

**Done when:**
- Each fixture case yields the right `advertised` and `invocation` facts.
- A `native-required` skill blocks when the advertised command does not match its staged digest.
- The Stage A tests (`skills-lock`, `skills-staging`, `skills-pilots`) pass unchanged.
- New test: `tests/skills-acp.test.ts`.

### A3. Codex native skill and review bindings (the rest of Stage A)

1. **`skills/list` on App Server.** Stage a bundle into `.agents/skills`. Ask App Server for its skill list and record the `advertised` fact from it. Mark a load observed only from a normalized event that proves it. Keep `skill_approval: false` unless the plan says otherwise.
2. **`review/start` for `review.code`.** On `codex.app-server`, run the review through `review/start` and map its output to `findings@1`:
   - `reviewedPaths`
   - findings with `path`, one-based `line`, `severity`, `summary` and exact `evidence`
   - an empty array for a clean report

   Add it as a `native-workflow` binding in `bundles/review-code/bundle.yaml`, behind a Codex version gate. `codex.exec` keeps the task brief.

**Done when:**
- Mock-provider tests cover the following, and skip with a reason when the Codex binary is older than the gate:
  - the skill list
  - a clean review
  - a review with findings
  - a review that edits a file and is rejected
- The existing report verifier accepts the mapped output, including zero source edits.
- `tests/codex-interactions.test.ts` passes unchanged.
- The PR records one real run on your machine.

### A4. First Studio tool path (core MCP Phase 1)

1. **Registry and manifest.** Add a tool definition registry with versioned schemas.
   - Each attempt gets an immutable tool manifest, derived only from approved grants and real readiness, with its digest on the attempt.
   - Old plans and the default no-tool run get no tools.
   - The first tools are `package.get_spec` and `contract.get_schema`, scoped to the current task and its allowed dependencies.
2. **Broker.** Add a typed controller broker that checks every call against:
   - the manifest
   - the attempt's lease and fence (`packages/execution-runtime/lease-manager.ts`)
   - the resource scope

   It records each invocation with an ID, outcome and size, and redacts before the ledger. A cancelled, superseded or stale lease cannot call. Call handling is read-only in this phase.
3. **Stdio server.** Add a minimal `devstudio-mcp` stdio server that relays to the broker over a channel bound to one attempt. Repository, user or plugin configuration must not be able to add a server.
4. **Attach.**
   - **Fixture:** speaks MCP, lists both tools and calls them.
   - **Claude coding adapter:** gets `--mcp-config` with `--strict-mcp-config` and only Studio's server.
   - **Surfaces:** `surfaces.mcp.attached` becomes true only where Studio attached the server and the probe passed.
   - **Docker and pull runners:** they have no relay until wave 3, so a required tool blocks there with a reason before the first turn.
5. **Evidence.** Record `ExecutionAttempt.tools` with the manifest digest, the attachment and probe, and the invocations. Chunk B renders it in Run and Review at merge.

**Done when:**
- The fixture coding run and a fixture read-only review both discover and call both tools, and the invocations are on the attempt.
- A required tool that is missing, has the wrong schema, or targets an unrelayed runtime blocks before the first turn.
- An ungranted tool, an out-of-scope resource, and a call on a cancelled or stale lease are each refused and recorded.
- No transport config or credential appears in prompts, diffs, logs or evidence.
- One live Claude run discovers and calls both tools. It is listed for the operator if the Claude login is unavailable.
- New tests: `tests/studio-tools.test.ts` and `tests/studio-tools-broker.test.ts`.

## Out of scope for this chunk

The following are left out:
- Claude and Pi over ACP (ACP Phases 3–4).
- The Claude Agent SDK host.
- MCP Docker and pull-runner relay, and Codex and OpenCode tool attachment (MCP Phase 2).
- Request tools and connectors (MCP Phase 3).
- Subtasks.
- Any Settings, Work, Plan or Review UI.
- The Docker egress files.

## Handoff

- Open a draft PR early. Keep `npm run typecheck`, `npm test` (with `rg` on `PATH`) and `npm run conformance` green.
- Merge `main` into the branch before asking for review.
- In the PR description, list:
  - every new contract field
  - how old plans and jobs behave
  - each `(confirm)` against upstream docs or binaries
  - each live run, with its versions
- End with a table of the acceptance items above and the test that proves each one.
