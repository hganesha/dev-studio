# SDLC Dev Studio — Multi-Harness Orchestration & Dynamic Agent Execution Environment (v1.0)

Local-first developer edition of the specification. The local supervisor analyses repositories, plans dependency-aware work packages, and selects a coding harness for each package (Codex, Claude Code, OpenCode, Pi). The **Environment Factory** compiles a deterministic environment for each package. Each package then runs in its own isolated workspace. The platform verifies the results independently, integrates them in a controlled way, and delivers them.

```
npm install
npm start            # builds the Studio UI, then serves UI + API on http://127.0.0.1:8080
npm test             # unit, integration and end-to-end tests
npm run conformance  # harness and runtime adapter conformance checks
npm run demo         # runs the node-service scenario on native fixture.acp, including approval and steering
npm run cli -- help  # CLI over the same API
```

Requires Node ≥ 20 and git. Docker, the harness CLIs and cloud runners are optional. When they are missing, the platform tells you so and does not fake success (see *Honest capability gaps*).

Harness components in `registries/components/03-harnesses.yaml` select an integration per harness. The defaults are `integration: auto` and `protocol: cli`. Codex uses App Server when the executing runtime has Codex 0.171 or later and its App Server command is available. To force an integration for live checks, set `DEVSTUDIO_HARNESS_INTEGRATION=codex:exec,claude:cli`. To exercise ACP on the verified fixture, set `DEVSTUDIO_HARNESS_PROTOCOL=fixture:acp`. The standalone demo selects ACP automatically and prints the workspace containing its evidence. Set `B` to an existing Studio API URL to run the demo using that server's settings.

The desktop harness guide covers selecting developer credentials and independently qualifying Codex, Claude Code, Pi and OpenCode on macOS and WSL2. [Desktop harness execution](docs/desktop-harness-execution.md)

## HTTP API contracts

The [control-plane OpenAPI specification](docs/openapi.yaml) covers the HTTP API shared by the web UI, CLI, desktop launchers and runners, including the signed GitHub webhook. The [Docker model proxy specification](docs/model-proxy.openapi.yaml) covers the private sidecar’s health check and provider forwarding routes. Provider-specific request and response formats come from the selected model provider.

Run `node --import tsx --test tests/openapi.test.ts tests/model-egress.test.ts tests/model-connections.test.ts` to check controller route coverage, sample live responses and proxy behavior.

## Try it in the Studio

1. **Launchpad → Load conformance fixtures.** This registers 7 repositories from `fixtures/`, each copied into `.devstudio-data/repos` as a real git repo. `node-service` is deliberately left *dirty*: it has an uncommitted README note and an untracked `scratch.txt`.
2. **Start an initiative** on `node-service`, select **Conformance demo**, and choose **Analyse & plan**. The planner produces two dependency layers.
   - Layer 1: WP-01 and WP-02.
   - Layer 2: WP-03 (blocked until WP-01 and WP-02 are *integrated*).
3. **Approve plan → Dispatch ready.**
   - WP-01 and WP-02 run in parallel, each in its own Git checkout.
   - WP-02 crashes on purpose after its first edit. It then asks for `runtime.python` mid-run, which creates environment **revision 2**. Finally it resumes from its **portable checkpoint** on its fallback harness.
4. **Integrate.** The batch runs through Collect → Verify → Reconcile → Integrate (cherry-pick `-x`) → Validate (re-runs tests on the combined tree) → Review → Publish → Deliver.
   - The result is a local branch `devstudio/delivery/<initiative>`.
   - Your checkout, branch and uncommitted changes are left alone.
5. WP-03 now becomes **Ready**. Dispatch it, then integrate again. The second batch extends the same integration branch.
6. **Environment Center:** choose any repository, profile, harness and isolation level, then compile the environment *without provisioning anything*. You can inspect:
   - the 8 layers, requirement provenance, runtime candidates and why each was rejected
   - the Dockerfile / compose / k8s / cloud-init artifacts
   - the lock, and the policy decisions

   **Copy proposed environment specification** copies all of it.

## Studio surfaces (§40–42)

| Surface | What it shows |
|---|---|
| Launchpad | Overview, fixture bootstrap, initiative creation, harness availability, local runner inventory, restart-recovery notices |
| Repositories | Scanner output (§9): every DependencyFact with its classification and file:line provenance, conflicts with resolution options, git state, workspace/delivery strategy |
| Design & Planning | Solution design, a dependency-layer canvas, readiness reasons, scope conflicts, WorkPackage specs, approve / dispatch / harness override |
| Environment Center | Compile-only preview (§42): profile presets, harness picker, Standard/Dedicated isolation, network profile, approvals for inferred requirements, live environments with **Expand** |
| Agent Cockpit | Executions, live SSE event stream, steer, cancel, resume on any harness, lease and fencing token, checkpoint, environment revisions, verification |
| Changes & Evidence | Diff for each change set and the full ExecutionEvidence bundle (§39) |
| Integration & Delivery | Batch pipeline per step, retry, deliveries (local-commit / patch-bundle / pull-request) |
| Runner Center | Inventory (live and declared pools), lease reservations, the §21 capacity estimator (20 agents → 3/VM, 7 VMs, 21 slots, 95%), workload profiles |
| Registry | Component lifecycle governance. Agents may *propose*; certifying them is rejected. Also: audit trail, skills |
| Governance | Append-only event ledger (live), harness capability matrix, policy |

## Repository layout (§44)

```
apps/
  control-plane/      Fastify API (§36) + composition root (platform.ts) + CLI (cli.ts)
  runner-daemon/      registers a host as a runner, heartbeats, drains on SIGTERM (§19)
  studio-web/         React + Vite Studio UI (served from apps/studio-web/dist)
packages/
  contracts/          canonical devstudio/v1 types, EVENT_CATALOG
  common/             canonical JSON + sha256 digests, semver/constraint engine, globbing, git/exec helpers
  persistence/        operational store (atomic JSON snapshot; SQLite-equivalent for the local edition)
  evidence-ledger/    append-only, duplicate-safe engineering event ledger
  artifact-store/     content-addressed store with corruption detection
  repository-intelligence/  multi-ecosystem scanner, git analysis, workspace strategy, snapshots
  environment-factory/      requirement scanner · component registry · deterministic resolver · compiler ·
                            image materializer · runtime planner · readiness engine · expansion controller ·
                            runner registry
  policy-engine/      allow / deny / require-approval rules (privileged, network, lifecycle, sources)
  execution-runtime/  workload profiles, capacity estimator, fenced lease manager
  workspace-manager/  per-attempt Git checkouts from immutable source
  dependency-scheduler/  readiness (7 dependency kinds), scope-conflict detection, layering, cycle detection
  planning-engine/    Pi supervisor contract and workflow-aware heuristic planner
  context-compiler/   AgentContextBundle (instructions, scope, skills, MCP capabilities)
  verification-engine/  scope validation + acceptance checks (agent claims are never trusted)
  integration-engine/   batches, cherry-pick integration, aggregate validation, delivery
  workflow-runtime/   state machines (§30), WorkflowEngine (dispatch, retry, checkpoint, expand, reconcile)
adapters/
  harness-{codex,claude,opencode,pi}  CLI adapters (structured JSON output → AgentEvents)
  harness-fixture     deterministic conformance agent (stdio JSONL)
  runtime-{native,docker,remote}      RuntimeAdapter implementations
registries/           components (with install recipes), skills, capability aliases, policies, runner pools, agents
fixtures/             conformance repositories (§52) — see fixtures/README.md
conformance/          adapter conformance suite
tests/                node:test suites
```

In this edition, install recipes live inside each component definition (`registries/components/*.yaml`), so there is no separate `recipes/` tree. The Pi supervisor contract is in `packages/planning-engine`.

## How the main guarantees are enforced

- **Deterministic environments (§11–15).**
  - Requirements from the 6 sources (repo, WP, harness, skill, capability, policy) are resolved against the registry, with default-version preference, platform conditions, alternatives and cycle detection.
  - The resolved set is pinned into a lock: compiler version, registry revision, and per-component recipe digests.
  - `imageKey` is the sha256 of the canonicalised `{base, components, recipes, platform, compiler}`. `dependencyCacheKey` adds the lockfiles and the tenant.
  - The same inputs always produce the same digests (tested).
- **Inferred requirements are never installed automatically.** They show up as `pendingApprovals` until someone approves them. Privileged components are denied by policy.
- **Runtime selection** happens in two steps. First an eligibility filter: platform, hardware, security profile, network profile, capacity, live toolchains. Then an optimiser. The rejection reasons for every candidate are kept. Security is never traded for cost: dedicated isolation only binds to dedicated VMs.
- **Isolation and user changes.** Every attempt gets a private Git checkout from the approved snapshot and accepted dependency commits. Platform-private state in `.devstudio/` stays out of delivery diffs.
- **Leases and fencing.** Every execution holds a TTL lease with a monotonically increasing fencing token. A superseded holder is rejected.
- **Restart recovery.** On startup, `reconcile()` marks orphaned executions *Interrupted* and records the event. **Resume** continues from the last portable checkpoint, on the same harness or a different one.
- **Evidence-gated integration.** Only platform-run checks count: scope validation, the verify command, and a secret scan of added lines.
  - Integration re-validates the combined tree.
  - It refuses to publish a batch that fails structural review.
  - Delivery is idempotent.
- **Delivery controls.** Only the integration engine publishes a delivery ref. Native execution is for trusted local work. Docker isolates the workspace mount, and review runs enforce read-only source access.

## API (§36)

All routes are under `/api`:

- **Repositories:** `repositories/register`, `/:id/inspect`, `/:id/snapshot`
- **Planning:** `initiatives`, `initiatives/:id/plan`, `plans/:id/approve`, `plans/:id/contracts/approve`, `plans/:id/dispatch-ready`, `packages/:id/dispatch`
- **Environments:** `environments/compile|resolve|provision`, `environments/:id/expand`
- **Executions:** `executions/:id` (plus `/steer`, `/cancel`, `/resume`)
- **Events:** `executions/:id/events` (SSE), `events/stream` (SSE), `events`
- **Integration and delivery:** `integration/enqueue`, `integration/batches`, `delivery/:id/publish`, `deliveries`
- **Runners:** `runners`, `runners/register`, `runners/:id/heartbeat`, `capacity/estimate`
- **Governance:** `harnesses`, `registry/components` (plus `/propose`, `/:id/transition`), `registry/skills`, `policy`, `artifacts/:hex`, `gc`

## Remote runners

Configure a runner-scoped identity in the controller's auth file. Set `DEVSTUDIO_TOKEN` on the worker to that identity's token. The worker needs a copy of Dev Studio and its Node dependencies. Use HTTPS outside loopback.

```sh
npm run runner -- --api https://studio.example.com/api --id builder-07 --jobs --runtime docker
npm run cli -- dispatch WP-01 --plan <planId> --runner builder-07
```

Use **Execution runner** in Planning to pick an online runner. `--runtime native` is available for trusted workers. `--jobs` enables the authenticated pull channel. A runner that only registers inventory is ineligible for execution. Plan approval and dispatch stay on the controller.

The controller sends a Git bundle for the locked commit and any approved checkpoint patch to a private runner workspace. The bundle can include history reachable from that commit. Use workers authorized to read the repository. The transport currently accepts source bundles up to 16 MiB and patches up to 8 MiB. The worker streams output, returns a patch or report, and executes package and aggregate checks in fresh workspaces. Configure model credentials on the executing worker. Controller credentials are outside the job payload.

A controller restart interrupts in-flight remote jobs. Workers discard runtimes from a previous controller epoch or after losing contact. Resumes use the last checkpoint received by the controller.

## Isolated model access

Select **Isolated model endpoints** in Planning or pass `--network approved-model-endpoints`. The Docker agent stays on its internal network. A separate HTTPS CONNECT proxy permits the model domains bound to the selected harness and checks that TLS names the approved destination. The proxy does not terminate TLS. Verification containers stay offline from model endpoints. The bundled recipes allow `api.openai.com` for Codex and `api.anthropic.com` for Claude. Configure the harness API credential on the executing runner. The Docker harness does not import host login files.

## Greenfield and user input

Choose **New project** in Launchpad or `--workflow bootstrap` in the CLI. Supply an acceptance command such as `npm test` or `node app.cjs`. Dev Studio can bootstrap an unborn Git repository, verify a fresh checkout, and publish its first commit to a delivery branch.

Use **Send instruction** in Agent Cockpit to steer an active Codex App Server turn, including greenfield work and read-only reviews. Codex questions appear as reply forms. Command approval cards for writable work show the command and let an approver authorize one invocation or deny it. The CLI lists pending requests in execution details and accepts `reply` and `tool-approval`. When control-plane authentication is configured, operators can steer and reply, and approvers can also decide tool requests. Approvals are scoped to the execution and keep the selected runtime boundary in force.

Codex packages use App Server with Codex CLI 0.171 or newer. Set `DEVSTUDIO_CODEX_APPROVAL_COMMANDS` on the executing runner to a comma-separated list of executable names that require approval in writable packages, for example `npm,git`. Older native Codex installations use the headless CLI, which queues steering in the next attempt’s task brief. The fixture harness supports live steering.

## Fix and review pilots

In **Launchpad**, choose **Bug fix** and supply the regression command and a distinctive message from the expected baseline failure. Enter an acceptance command when the repository test command cannot be inferred. The verifier runs the same regression on the approved baseline and candidate using freshly provisioned environments. The CLI also accepts `--test-files` to overlay explicitly approved candidate test files onto the baseline.

Choose **Read-only review** for findings against a repository snapshot. Codex App Server passes the final reply to the independent verifier. The verifier requires zero source edits and checks each finding’s line number and excerpt against the approved commit. Clean reports use an empty findings array. Open the verified artifact in **Integration & Delivery**, or read the report with `npm run cli -- execution <executionId>`.

```sh
npm run cli -- initiative "Fix the total" --repos <repoId> --workflow fix --probe "node test.cjs" --expected-failure "wrong total"
npm run cli -- initiative "Review the total" --repos <repoId> --workflow review
```

Approve the generated plan before dispatch. The Studio lets you select the `approved-registry` policy for trusted native execution where the default restricted policy cannot bind to a native runner. Read-only native execution requires Seatbelt on macOS or bubblewrap on Linux. Docker provides a read-only workspace mount with a separate writable report directory.

## Brownfield repository knowledge

Select repositories in **Launchpad** and enable **Brownfield repository knowledge (RKP)**. Use **Analyze selected repositories** to run a scan or **Analyse & plan** to attach the scan to work packages. Repository Explorer shows the commit, inventory, component classifications, source citations, coverage, and abstentions. A work package receives the RKP summary only when the execution uses its pinned commit. The full verified bundle is stored under `DEVSTUDIO_DATA/rkp/<analysis-id>/.rkp/knowledge`.

Dev Studio calls the `gh-model` Python compiler. The default engine is a sibling checkout at `../gh-model/repo-intelligence` with its `.venv/bin/python`. Set `DEVSTUDIO_RKP_ENGINE` and, if needed, `DEVSTUDIO_RKP_PYTHON` on the control plane for another installation.

- **Rules only** runs the extractors and classification rules locally.
- **Decision model** allows a configured Jev, Microsoft Decision, Cohere Rerank, or Azure OpenAI choice model to resolve ambiguous decisions. The compiler records the result or abstention with the evidence.
- **LLM hypotheses** enables behavior candidates, business-rule and workflow candidates, or both, using the configured Azure OpenAI LLM deployment. The compiler retains these as hypotheses.

Models are opt-in per run. Configure credentials on the control plane using the engine's provider settings, such as `RKP_MSDECISION_ENDPOINT`, `RKP_MSDECISION_DEPLOYMENT`, and `RKP_MSDECISION_API_KEY` for Microsoft Decision, or `RKP_AZURE_OPENAI_ENDPOINT`, `RKP_LLM_DEPLOYMENT`, and `RKP_AZURE_OPENAI_API_KEY` for the LLM. Set `RKP_ALLOW_PROVIDERS` to explicitly allow the chosen providers. In a shared control plane, model-backed analysis requires an approver or admin. Restricted repositories use rules-only analysis.

### Source and delivery selection

In **Start a task**, choose a task type such as **Greenfield project**, **Brownfield feature**, or **Migration**. Attach a registered source or browse for a folder on the Studio host. Set `DEVSTUDIO_FOLDER_ROOT` to change the folder browser's starting root. In a shared control plane, folder browsing and registration are admin operations.

For each Git source, select a branch and optionally a repository-relative folder. Planning pins the commit from that branch. A source folder limits writable paths and review citations. RKP analyzes the pinned repository tree.

For change-producing tasks, choose the source repository or a separate repository or local folder as the delivery destination. For Git, choose an existing or new target branch or let Studio name one. Choose a branch that is free of active checkouts when delivering. Integration validates the combined tree before publishing. A plain folder receives a verified patch file under its own unique name.

## UI previews

Choose **Run UI preview fixture** in Launchpad and open **UI preview** in Agent Cockpit once the execution succeeds. The panel opens at a compact height and can expand.

For your own change-producing workflow, enter **Static HTML preview** and an optional **Preview build command** in Launchpad. The API accepts the same inputs in `checks.preview`, for example `{"path":"dist/index.html","build":"npm run build:preview"}`. The verifier captures the HTML from a fresh checkout of the accepted candidate in the selected runtime. The preview supports pre-rendered HTML with inline CSS and embedded images. The frame disables scripts, forms, and external resources.

## Advanced workflow evidence

Select a workflow in **Launchpad** and enter its verification inputs as JSON. The CLI accepts the same JSON through `--checks-file`. The approval pins these inputs. Integration reruns the workflow verifier on the combined tree before delivery.

| Workflow | Verification inputs and evidence |
| --- | --- |
| Modernization | `probe` emits JSON observations from the supported corpus. `compatibility` lists `{ "name", "command" }` entries. Each command passes on both trees and the observations match. |
| Conversion | `probe` runs on the pinned source and `targetProbe` runs on the candidate. Both emit comparable JSON, including any expected error outcomes as case data. Specify `tolerance` for an absolute numerical tolerance. |
| Performance | `test` checks correctness on both trees. `probe` emits `{ "value": 42, "unit": "ms" }`. Supply `metricUnit`, `direction`, and `minimumImprovementPct`. The verifier alternates baseline and candidate measurements and compares medians. Set `samples` between 3 and 15. |
| Migration | `prepare` seeds disposable state. `sourceProbe` and `targetProbe` emit the same normalized JSON record array. `probe` migrates the state and `recover` restores it. The verifier checks the target and recovered source against the seed. |
| Audit | `controls` pins the control IDs. The read-only report records one assessment per ID and cites source for each passed or failed control. Unassessed controls carry a reason. |

For comparison, benchmark and migration workflows, `inputFiles` can pin dataset or harness files from the baseline. Use `migrationOrder` to list repository IDs in producer-to-consumer order and `byRepository` to override checks for individual stages. A consumer receives the producer's accepted commit and verification artifact.

Set `services` to capabilities such as `["database.postgresql", "cache.redis"]` when a workflow needs them. Docker starts disposable services and health-checks them before granting the lease. Verification recreates the exact service images with fresh state. The runtime exports connection parameters under `DEVSTUDIO_POSTGRESQL_` and `DEVSTUDIO_REDIS_` prefixes. Service credentials live in the container environment.

## Shared control plane

For the shared macOS and Windows launcher interface, profile selection, readiness, and shutdown, see the [desktop startup contract](docs/desktop-startup.md).

Loopback mode works without credentials. For shared access, terminate TLS at a reverse proxy and set `DEVSTUDIO_PUBLIC_ORIGIN` to the browser-facing HTTPS origin. Set `DEVSTUDIO_AUTH_FILE` to a JSON array of identities. Each entry has `id`, `role`, and a unique random `token` of at least 32 characters. Runner identities also specify `runnerId`. An identity may also list `workspaces` (Studio workspace IDs, or `"*"` for all) and `projects`; left out, it sees the `default` workspace, which holds everything made before workspaces existed. Tasks, plans, attempts, artifacts, usage lookups and event streams outside those answer 404, and lists leave them out. Admins see every workspace. Keep the file outside the workspace. Non-loopback mode requires both settings. Roles apply within the identity's workspaces.

- `viewer` reads workspace state and evidence.
- `operator` plans and dispatches approved work under the default policy.
- `approver` also approves plans and contracts, grants execution overrides, and publishes deliveries.
- `admin` also registers repositories and manages the registry.
- `runner` registers and heartbeats for its assigned runner ID.

Browsers sign in using the identity ID and token. The CLI and runner daemon use `DEVSTUDIO_TOKEN`. The ledger records the authenticated identity for approvals and API mutations.

## GitHub delivery

Configure `DEVSTUDIO_GITHUB_TOKEN` on the controller and use a GitHub `origin` on the registered repository. The token needs repository Contents and Pull Requests write access. Choose **GitHub draft pull request** under Integration & Delivery or pass `--strategy pull-request` to the CLI. Dev Studio publishes the validated head to its delivery branch, then creates or reuses the open draft against the default branch. [GitHub pull request permissions](https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request)

## Local edition limits

- Normal workflows need an installed, authenticated coding harness. The fixture runs only when explicitly selected for conformance.
- PostgreSQL and Redis have live Docker service recipes. Other registered services need a health-checked runtime recipe before dispatch.
- The pull transport runs jobs on existing native or Docker workers. VM and Kubernetes provisioning require a separate infrastructure adapter.

## Tests

- `npm test` covers:
  - semver / constraint engine
  - §21 capacity reference values
  - lock determinism
  - §53 environment differentiation (backend / frontend / E2E)
  - conflict reporting with provenance
  - inferred-requirement approval gating
  - privileged denial
  - Mac / Windows platform binding
  - dedicated isolation
  - image hygiene
  - registry governance
  - lease fencing
  - conflict-aware scheduling and cycles
  - scope validation
  - state machines
  - ledger idempotency and CAS tamper detection
  - failed and overlapping integration, plan revision identity, approved contract hydration, native verifier credential isolation, fix and report evidence, and unborn and directory snapshots
  - a full end-to-end run: plan → parallel run → crash and checkpoint recovery → dynamic expansion → integration → idempotent delivery → user-change preservation → controller restart and reconciliation → resume → second integration batch
- `npm run conformance` checks every harness and runtime adapter against its contract.
- `DEVSTUDIO_TEST_DOCKER=1 node --import tsx --test tests/docker-services.test.ts` checks service isolation and image reuse with live containers.
- `DEVSTUDIO_TEST_MODEL_EGRESS=1 node --import tsx --test tests/model-egress.test.ts` checks the isolated proxy with a synthetic model response and an unauthenticated OpenAI connectivity check.
