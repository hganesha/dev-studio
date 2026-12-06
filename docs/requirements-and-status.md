# Dev Studio requirements and implementation status

**Snapshot · 6 December 2026** · [Main at `e5c02be`](https://github.com/hganesha/dev-studio/commit/e5c02be2570f75ea2031aafe917284ca67ee8bfb) · [Merged PR #32](https://github.com/hganesha/dev-studio/pull/32)

Dev Studio lets a developer take a change from a written request to a verified branch, patch, or pull request. The developer retains control over which source leaves the machine, what an agent can change, which checks establish success, and who can publish or merge the result.

**Current assessment.** Teams can run the source installation locally and dispatch jobs to workers they provision. Main includes per-runner credentials, direct API planning, interactive agents, independent verification, and governed GitHub delivery. Two release gates remain open. Desktop distribution needs signed-package and real-machine evidence. A hosted service needs controller isolation, organizational identity, and a tested recovery path.

| Question | Answer at this snapshot |
| --- | --- |
| Can I try the workflow without an account? | Yes. The fixture demo exercises planning through local delivery without a paid model or GitHub account. |
| Can I choose how each coding agent authenticates? | Yes. Save a choice per runner and agent in **Settings → Credentials**. Remote workers resolve their own credentials. |
| Can an API key alone execute arbitrary coding tasks? | Direct provider APIs can plan. Execution still requires a compatible coding agent. A Studio-owned coding loop is proposed in W4-S7. |
| Can an agent delegate work or fix failed CI independently? | Main displays agent-reported child sessions and CI failures. A separate branch adds managed read-only subtasks. Applying child patches and guided CI repair remain planned. |
| Can an organization run Studio in its cloud account? | It can operate a shared controller and enroll existing machines. Automated cloud provisioning, multi-controller failover, and multi-tenant hosting remain proposals. |

[Requirements](#product-requirements) · [Workflow checks](#workflow-acceptance) · [Credentials](#credentials-and-trust) · [Delivery](#integration-and-delivery) · [Wave 4](#wave-4-development) · [Deployment](#deployment-and-release-gates) · [Evidence](#verification-and-handoff)

## How to read the status

| Status | Meaning |
| --- | --- |
| **Merged** | The behavior exists on the main revision above. The cited implementation or test defines its scope. |
| **Partial** | Some required behavior is merged. The row identifies the remaining work or qualification. |
| **Branch** | Code and tests exist in a local integration branch. They have yet to land on main. |
| **In progress** | Development files were observed in a separate worktree without an integrated commit. |
| **Planned** | A design or acceptance target exists. No implementation of the complete capability was found in the reviewed code. |
| **Decision** | A product or operating choice remains open. No delivery commitment is assumed. |

Status describes implementation. Passing a fixture test establishes behavior under controlled inputs. Shipping an installer, qualifying a live provider, and recovering a hosted installation each require additional evidence. The requirements below use observable outcomes so that a reviewer can challenge a status without relying on a roadmap date.

## Product requirements

### People, authority, and settings

A personal installation starts on loopback. Shared operation requires configured access and a trusted HTTPS endpoint. The controller enforces roles and data scope even when the caller bypasses the web UI. A Studio workspace groups projects and access rules. An execution workspace is the temporary checkout for one attempt.

| ID | Requirement and acceptance condition | Status and evidence |
| --- | --- | --- |
| AUTH-01 | A viewer can inspect permitted work, evidence, and previews. Attempts to dispatch, approve, or publish are denied. Identities restricted to projects cannot inspect another project's work. | **Merged** · [Access checks](../apps/control-plane/src/access.ts) and [scope tests](../tests/scope-settings.test.ts) |
| AUTH-02 | An operator can plan, dispatch approved work, steer, reply, cancel, and resume within granted limits. A dispatch requesting elevated network access or extra approvals must fail for an operator. | **Merged** · [Access tests](../tests/control-plane-access.test.ts) |
| AUTH-03 | An approver can accept a plan, decide an agent permission, authorize environment expansion, publish, and authorize a merge. A request or a recorded decision from an agent cannot confer these rights. | **Merged** · [Access policy](../apps/control-plane/src/access.ts) and [request tests](../tests/studio-tools-requests.test.ts) |
| AUTH-04 | An admin manages installation settings, runners, connections, and credentials. A runner identity may register, heartbeat, claim and complete jobs, and relay tools only for its bound runner ID. | **Merged** · [Credential permissions](../tests/runner-credentials.test.ts) and [worker transport](../tests/remote-transport.test.ts) |
| CFG-01 | Resolve supported settings from task, repository, project, workspace, installation, then built-in default. Show the effective source and honor policy locks. A lower scope cannot override a lock. | **Merged** · [Scope service](../apps/control-plane/src/scope.ts) |
| CFG-02 | Let a team choose an execution profile with agent, integration, model connection, and tier mappings. Record the effective choice on the plan. Editing the profile must leave an approved plan unchanged. | **Merged** · [Profile tests](../tests/execution-profiles.test.ts) and [tier tests](../tests/model-tier.test.ts) |

### From request to approved plan

| ID | Requirement and acceptance condition | Status and evidence |
| --- | --- | --- |
| SRC-01 | Register a local checkout or directory, start a new repository, or import a permitted GitHub repository. Pin the selected source and record the revision. A normal run must preserve unrelated edits and untracked files in the developer's checkout. | **Merged** · [Snapshots](../packages/repository-intelligence/snapshot.ts), [selection tests](../tests/task-selection.test.ts), [GitHub import](../tests/github-app.test.ts) |
| SRC-02 | Support steps spanning multiple repositories. Give each member a stable path and its own writable or read-only scope. Reject writes to a read-only member and split accepted changes back into their originating repositories. | **Merged** · [Shared workspace](../tests/shared-workspace.test.ts) and [remote execution](../tests/shared-remote.test.ts) |
| SRC-03 | Offer a study of the pinned existing code before planning. Record the analysis source and expose missing prerequisites. Model-assisted study requires opt-in and restricted repositories use local rules only. | **Merged** · [Repository intelligence](../packages/repository-intelligence/rkp.ts). The optional external analysis engine must be installed separately. |
| PLAN-01 | Accept an objective, repositories, work type, scope, checks, and destination. Allow a standard plan without a model. When decomposition is enabled, validate the proposed packages, dependencies, and paths. Reject cycles and proposals over eight packages. Explain fallback when a proposal fails. | **Merged** · [Plan validation](../packages/planning-engine/plan-validation.ts) and [planner tests](../tests/model-planner.test.ts) |
| PLAN-02 | Allow an installed planner or a direct OpenAI Responses or Anthropic Messages request. Show what will be sent and the fallback policy. Record the actual route, model when available, and fallback reason. A direct planning call grants no execution authority. | **Merged** · [Planning routes](../apps/control-plane/src/planner-route.ts) and [API tests](../tests/api-planning.test.ts) |
| PLAN-03 | Let users preview and compare prompt variants, save revisions, and activate a chosen revision separately. Retain the prompt references and rendered brief used by each attempt so a later edit cannot silently rewrite its evidence. | **Merged** · [Prompt trials](../tests/prompt-trials.test.ts) and [provenance](../tests/prompt-provenance.test.ts) |
| PLAN-04 | Bind workflow and domain skills to reviewed versions. Show scanner suggestions, effective binding, and permitted fallback. Reject a changed digest or a required binding that the runner cannot honor. | **Merged** · [Profiles](../tests/skill-profiles.test.ts), [locks](../tests/skills-lock.test.ts), [staging](../tests/skills-staging.test.ts) |
| PLAN-05 | Before approval, show dependencies, paths, checks, execution choices, and policy decisions. Pin a desktop target's runner, runtime, OS, and architecture. A target change needs a new plan revision. Legacy unpinned plans retain scheduling behavior. | **Merged** · [Target contract](desktop-targets.md) and [approval tests](../tests/desktop-target.test.ts) |

### Execution, interaction, and recovery

A normal writable step moves through **Planned → Ready → Provisioning → Running → Verifying → Integration queued → Integrated → Delivered**. Read-only work can finish after verification. A successful agent process tells Studio to evaluate the result. The verifier, integrator, and publisher make separate decisions. [State transitions](../packages/workflow-runtime/state-machines.ts)

| ID | Requirement and acceptance condition | Status and evidence |
| --- | --- | --- |
| RUN-01 | Release dependent work only after its prerequisites and required contracts are satisfied. A consumer must receive the accepted upstream revision. Overlapping changes must be serialized or rechecked before integration. | **Merged** · [Dependency contracts](../packages/dependency-scheduler/contracts.ts) and [multi-repo tests](../tests/multi-repo.test.ts) |
| RUN-02 | Resolve dependencies, lock versions, evaluate policy, and check capacity and readiness before a model turn. Return an actionable reason for a missing CLI, invalid credential, unsupported runtime, or unapproved requirement. | **Merged** · [Environment tests](../tests/environment-factory.test.ts) and [integration selection](../tests/integration-selection.test.ts) |
| RUN-03 | Use native execution for trusted work or Linux Docker for isolation. Check runtime-specific enforcement and network policy. Provision disposable PostgreSQL or Redis where requested and verify against fresh services. Release resources after cancellation or failure. | **Merged** · [Runtime tests](../tests/runtime-and-scheduling.test.ts), [services](../tests/docker-services.test.ts), [egress](../tests/model-egress.test.ts) |
| RUN-04 | An enrolled worker pulls jobs, executes the approved launch descriptor, and returns bounded results. Reject an incompatible worker before a required operation. Inventory-only registration must never imply that the worker can take jobs. | **Merged** · [Transport](../packages/runner-transport/jobs.ts) and [daemon](../apps/runner-daemon/src/worker.ts) |
| RUN-05 | Show only supported steering, replies, approval and cancellation actions. Keep child-session identities and pending decisions separate. By default an unanswered tool approval expires after 30 minutes, or sooner at the attempt deadline. Reject late replies. | **Merged** · [Interactions](../tests/codex-interactions.test.ts), [ACP sessions](../tests/acp-client.test.ts), [expiry](../tests/approval-expiry.test.ts) |
| RUN-06 | Mark interrupted work on restart, resume from an available checkpoint, and reject stale completions when a lease expires or is replaced. A second worker must never commit a late result under an old lease. | **Merged** · [Attempt engine](../packages/workflow-runtime/engine.ts) and [leases](../packages/execution-runtime/lease-manager.ts) |
| RUN-07 | Record the attempt, source, environment, agent mode, inputs, checks, evidence references, and resulting change. Review must distinguish a blocker, repair request, cancellation, interruption, and failed verification. | **Merged** · [Task summaries](../tests/initiative-summary.test.ts), [ledger](../packages/evidence-ledger/ledger.ts), [artifacts](../packages/artifact-store/cas.ts) |

### Workflow acceptance

**VER-01 · Merged.** Studio must run the approved checks independently against the appropriate fresh trees. A passing agent transcript cannot substitute for a missing check. Each row gives the minimum workflow-specific evidence in addition to applicable scope and secret checks. [Workflow definitions](../packages/verification-engine/workflows.ts) · [Advanced workflow tests](../tests/advanced-workflows.test.ts) · [Criterion semantics](../tests/verification-criteria.test.ts)

| ID | Workflow | Acceptance evidence |
| --- | --- | --- |
| VER-02 | Feature or bootstrap | The supplied or inferred command passes on the candidate. A new repository can receive its initial commit on a delivery branch. |
| VER-03 | Bug fix | The baseline fails with the expected signature and the candidate passes the same regression check. An unrelated baseline failure is insufficient. |
| VER-04 | Review or audit | Source stays unchanged. Findings refer to real pinned paths and evidence. Each requested audit control has an assessment or a reason it could not be assessed. |
| VER-05 | Modernization or conversion | Compare structured observations from the two implementations within the approved tolerance. Modernization also runs compatibility commands on both trees. |
| VER-06 | Performance | Pass correctness checks, alternate baseline and candidate runs, and compare median results from 3–15 samples in the declared unit and direction against the required improvement. |
| VER-07 | Migration | Prepare disposable state, collect baseline records, migrate, compare normalized records, then exercise recovery and verify the restored state. Honor approved repository order. |
| VER-08 | Optional UI preview | Capture the selected HTML file from a clean candidate after any configured build. Block scripts, forms, and external resources. Review the stored result alongside the diff. [Preview tests](../tests/ui-preview.test.ts) |

**Interpretation limits.** A zero test exit code proves that command passed. A missing test-file warning does not by itself fail a run. The added-line secret detector recognizes known formats and cannot establish that an arbitrary change contains no sensitive data. Live platform checks need a provisioned target.

## Credentials and trust

**CRED-01 · Merged.** In **Settings → Credentials**, choose a runner, choose an agent's source, test it, and save it. A test must leave the saved assignment unchanged. Saving affects future attempts. Undo discards the draft, and saving **Automatic** removes the override. A stale revision must prompt a refresh. Verify by switching runners and reloading. [Screen](../apps/studio-web/src/views/Credentials.tsx) · [Service](../apps/control-plane/src/runner-credentials.ts) · [Browser tests](../tests/ui-flow.test.ts)

| ID | Placement or action | Required behavior on main | Status |
| --- | --- | --- | --- |
| CRED-02 | Local native CLI | A local loopback controller without shared authentication can request a terminal using a fixed command. Complete the agent's own sign-in there. Show the command for manual use. Pi uses `/login` inside its session. Support Claude's macOS Keychain and provider selection for Pi and OpenCode. | **Merged** |
| CRED-03 | Saved provider key | Create, replace, test, or revoke an encrypted OpenAI or Anthropic connection. Show whether a key is set and the last probe outcome. A compatible local native agent can use a saved key at the provider's default address. Reject a revoked key, cross-workspace use, or a conflicting pinned connection. | **Merged** |
| CRED-04 | Shared or remote native runner | Sign in as the executing user on that machine, or select an allowed variable from the daemon environment. Send a reference to the worker. Keep login files, API keys, and interactive authentication output off the job channel. | **Merged** |
| CRED-05 | Docker | Resolve an eligible worker variable. Keep host login files out of the container. For supported local Docker profiles the model proxy signs requests with the bound key and takes precedence over the row selection. | **Merged** |
| CRED-06 | Credential tests | Native tests check CLI availability, readability and known expiry. Docker tests check the host input and defer image checks to dispatch. A saved-key access test requests the provider's model list. An offline test cannot detect every server-side revocation or prove access to a particular model. | **Merged** |
| CRED-07 | Isolation and recovery | Keep references in settings. Scope resolved credentials to the agent, redact known values from outputs, and keep them out of independent verification. Fail an unavailable explicit choice without silently choosing another account. Replacing a key must allow the same reference to work again. | **Merged** |

**Operator implications.** Native code runs in a trusted environment. A selected native agent receives the credential it needs. A private agent home limits incidental exposure and cannot provide isolation from a malicious process running as the same OS user. Keep GitHub publisher credentials, package registry credentials, and model keys separate. For Windows desktop, the executing account and CLI configuration live inside the selected WSL2 distribution.

**Compatibility.** Pull workers need job protocol v4 for explicit credential selection and testing. Older workers may continue with Automatic. Studio tool relay requires v3 and launch descriptors require v2. A worker that lacks a required protocol must report that limit. [Job negotiation](../packages/runner-transport/jobs.ts) · [Credential isolation tests](../tests/runner-credentials.test.ts) · [Provider key tests](../tests/model-connections.test.ts) · [Proxy tests](../tests/model-broker.test.ts) · [Setup guide](desktop-harness-execution.md)

### Agent and tool boundaries

**AGENT-01 · Merged.** Discover capabilities on the executing runner, choose an eligible integration, and retain the actual choice with the run. An explicitly required mode that fails its probe must block before a paid turn. Automatic selection may use an allowed fallback. The Agent Client Protocol (ACP) carries session events and decisions. The Model Context Protocol (MCP) exposes approved Studio tools to compatible agents.

| Agent | Implemented execution choices | Constraint to surface to the user |
| --- | --- | --- |
| Codex | App Server or headless `exec` | App Server supports live steering, replies and one-time approvals. Availability depends on the runner's CLI probe. |
| Claude Code | Streaming CLI or Claude ACP bridge | An installed CLI alone does not establish bridge readiness. The separate SDK integration is W4-S6. |
| OpenCode | Headless CLI or ACP over standard input/output | A forced ACP route needs a successful handshake. Check the selected provider and model on that worker. |
| Pi | JSON CLI or opt-in Pi ACP bridge | Pi ACP cannot satisfy a required Studio tool grant. Use the CLI for supported installed-agent planning. |

**TOOL-01 · Merged.** The approved manifest limits which tools may run on native, Docker, or pull workers. A call must match the live attempt, lease, integration, and manifest. After cancellation, expiry, or runner loss, reject further calls. [Registry](../packages/studio-tools/registry.ts) · [Broker](../tests/studio-tools-broker.test.ts) · [Relay](../tests/studio-tools-relay.test.ts)

**TOOL-02 · Merged.** Approved reads can expose package specifications, contract schemas and validation, or CI for the authorized pull request and head. Requests can report blockers, ask for environment changes, record proposed decisions, and submit feedback. Replaying a request with the same idempotency key must preserve its first outcome. GitHub tokens stay on the controller. [Connection restrictions](../tests/studio-tools-connections.test.ts) · [Request replay](../tests/studio-tools-requests.test.ts)

## Integration and delivery

| ID | Requirement and acceptance condition | Status and evidence |
| --- | --- | --- |
| DEL-01 | Validate a combined candidate privately before advancing an accepted head. A failed member must prevent group publication. Holding a validated group for review must preserve the exact revisions. | **Merged** · [Integration engine](../packages/integration-engine/integration.ts) and [group tests](../tests/atomic-delivery.test.ts) |
| DEL-02 | Deliver a patch to a selected folder or update an eligible local branch without overwriting a checked-out branch or someone else's newer commit. These paths must work offline. | **Merged** · [Local and shared delivery](../tests/shared-delivery.test.ts) |
| DEL-03 | Publish an exact verified commit as a draft through a bound GitHub App or a selected personal GitHub identity for an unbound repository. On retry, verify identity and reconcile prior work before creating another draft. | **Merged** · [App publication](../tests/github-publication.test.ts) and [personal accounts](../tests/personal-github.test.ts) |
| DEL-04 | For a multi-repository release, prepare branches before opening drafts. If a later operation fails, reverse eligible earlier operations. Report any leftover branch, draft, patch, or package with a recovery action. External services can refuse compensation. | **Merged** · [Rollback tests](../tests/github-rollback.test.ts) and [atomic delivery](../tests/atomic-delivery.test.ts) |
| DEL-05 | For an eligible npm package, validate the version increase and registry credential before publication. Publish after repository delivery. Refuse an occupied version and show any unsuccessful rollback. Coverage is limited to the supported npm-compatible package layout. | **Merged** · [Registry tests](../tests/registry-publish.test.ts) |
| GH-01 | Authenticate and deduplicate webhooks. Use polling or manual refresh when appropriate. Show checks, reviews, and bounded failure details for the current pull request head. A stale event cannot clear a newer failure. | **Merged** · [Webhook tests](../tests/github-webhooks.test.ts) and [CI tests](../tests/github-ci.test.ts) |
| GH-02 | An approver can mark a Studio draft ready, merge an eligible head or enter a required merge queue. Recheck the head, base, reviews, and required check producers. A queued request stays pending until GitHub confirms the result. | **Merged** · [Merge tests](../tests/github-merge.test.ts) |
| GH-03 | Show a failed check as an item needing attention. Offer diagnosis and an approved repair on a different agent, then correlate new CI with the replacement head. | **Partial** · Failure visibility is merged. W4-S3 defines the repair workflow. |

### Operational requirements

| ID | Requirement and acceptance condition | Status and limit |
| --- | --- | --- |
| OPS-01 · Secret handling | Encrypt saved secrets, reveal only configuration metadata, and keep secret values out of events, previews, agent briefs, and verification output. Check rotation and removal with synthetic values and inspect persisted records for leaks. | **Merged** for the tested paths · [Secret store](../packages/persistence/secrets.ts) and [environment tests](../tests/env-secrets.test.ts). A native agent is still trusted with its selected input. |
| OPS-02 · Auditability | Trace a delivered change back to its approved plan, producing attempt, source, checks and authorization. Replaying a request or receiving a stale update must preserve the original evidence. | **Merged** for local evidence and delivery records · [Delivery tests](../tests/atomic-delivery.test.ts). Enterprise audit export is tracked separately in W4-S8. |
| OPS-03 · Availability | Recover a single controller from persisted state. Distinguish a missing worker from a completed job and show the last usable checkpoint. Test restart during publication and during rollback. | **Partial** · Local recovery exists. Multiple active controllers and measured disaster recovery require DEP-S1–S3. |
| OPS-04 · Compatibility | Keep existing plans readable, identify unsupported worker capabilities before launch, and preserve the documented UI, CLI and HTTP behavior for the same operation. | **Merged** for current contracts · [Launch selection](../tests/integration-selection.test.ts), [desktop startup](../tests/desktop-startup.test.ts), and [HTTP coverage](../tests/openapi.test.ts). Repeat on every protocol change. |
| OPS-05 · Capacity and cost | Bound resource consumption, expose queue and build timings, measure provider usage, and enforce budgets before offering elastic workers or a Studio-owned coding loop. | **Partial** · Current attempt timeouts and transport limits cover specific resources. Hosted quotas, cost ceilings and service-level targets require pilot decisions. |

## Wave 4 development

The local integration branch `claude/wave4-subtasks` was reviewed at `8b8da60`, based on `a5aa8d7`. Its brief is `docs/workchunk-w4-subtasks.md` at `4388fab`. The implementation commits below identify the inspected work even if that branch moves. They predate integration with PR #32. No open GitHub PR for these changes was found at the snapshot.

| Track | Status and inspected evidence | Requirement and acceptance gate |
| --- | --- | --- |
| **W4-S1 · Managed read-only subtasks** | **Branch** · `96a822c`, `tests/subtasks.test.ts` | Lock enabled presets into the approved plan. Give each child an immutable snapshot, separate environment, lease, limits and evidence. Test one-slot queuing, parent cancellation, stale completion, out-of-preset approval and refusal of nested delegation. Existing plans without delegation must stay disabled. |
| **W4-S2 · Writable delegation** | **Planned** · depends on S1 | Expose start, wait, apply and cancel through scoped tools and the UI. Accept a verified patch once. Recheck the parent lease, affected paths and snapshot generation. On conflict leave the parent untouched. Show the outcome in Run and Review and verify the parent before delivery. |
| **W4-S3 · CI diagnosis and repair** | **Planned** · depends on S1 and the existing GitHub CI path | Deduplicate by repository, PR, head, workflow, run attempt and failure fingerprint. Classify the failure. Diagnose read-only, approve an amendment, keep workflow files protected, and require the matching check on the new head. The proposed default repair budget is two. On exhaustion request human action. For human-owned branches offer a patch or companion PR. |
| **W4-S4 · Questions and agent plans** | **Branch** · `75f081f`, `tests/elicitation.test.ts` and `tests/elicitation-ui.test.ts` | Opt in to flat typed forms in ACP and Codex App Server. Decline unsupported URL or nested forms. Test answer, decline, expiry, late reply, and disabled mode. Show the latest agent checklist after reload, separate from Studio's approved plan. |
| **W4-S5 · Read-only ACP planning** | **Branch** · `e1d0cfb`, `tests/acp-planning.test.ts` | Offer only verified ACP planners. Deny write, command and fetch requests, validate the final proposal, and record protocol, version, route and fallback. Retain the operator override and Pi's sandboxed CLI path. |
| **W4-S6 · SDK host and Claude SDK** | **In progress** · local host, Claude and fixture adapter files plus `tests/sdk-host.test.ts` were visible in a separate worktree | Run an isolated worker per attempt. Exercise event translation, permission callbacks, steering, cancellation, tool grants, deadlines and cleanup. Verify pinned dependencies and a real authenticated run before qualifying the adapter. |
| **W4-S7 · Studio-owned API coding** | **Planned** · depends on S6 | Run bounded Responses and Messages loops inside the runtime. Broker provider access, limit file and command tools, enforce approvals and step/token/time budgets, and checkpoint each round. Fake providers must complete an edit, reject protected writes, report usage, and cancel mid-stream. |
| **W4-S8 · Enterprise GitHub** | **Branch** · `e7b877a`, `tests/github-enterprise.test.ts` and a branch runbook | Coordinate per-installation rate limits, reconcile uncertain writes, recover missed deliveries, separate reader and writer Apps, rotate keys, and gate features by GitHub Enterprise Server version. Test repository transfer, revocation and secret-free admin audit export. Qualify an actual enterprise installation separately. |

**Integration risk.** The branch and main both change planning and runner boundaries. Before merging, test the new planner and SDK paths with an explicit runner choice, a revoked key, a credential from a different workspace, and a worker without v4. Prove that a child cannot inherit wider access than the parent. Re-run approval, cancellation, redaction, and old-plan tests on the combined revision.

**End-to-end exit scenario.** Use a fixture parent to request an independent review, apply a verified child change once, and publish a draft. Inject a failed check. Have a different fixture agent diagnose and repair it after approval. Require the new head's check to pass. Replay the original event and verify that no duplicate repair or publication occurs.

Related designs cover [agent sessions](acp-plan.md), [skill binding and delegation](skill-acp-alignment-plan.md), [Studio tools](core-mcp-plan.md), [GitHub integration](github-integration-plan.md), and [runtime expansion](runtime-expansion-plan.md). Typed ACP v2 skills, MCP skill distribution, additional SDKs, and an editor-facing ACP agent remain separate options.

## Deployment and release gates

The December 5 deployment drafts (`deployment-options-plan.md` and `deployment-work-chunks.md`) are local planning inputs. Their baseline predates several merged features. This section updates their status against main and includes the acceptance criteria so readers can use it without those drafts. Deployment IDs carry a **DEP** prefix to distinguish them from Wave 4.

### Desktop

| ID | Status | Evidence available and next gate |
| --- | --- | --- |
| DEP-D0 · Startup | **Merged** | Browser and CLI can attach to a profile, report readiness and distinguish the backend owner from another client. Exercise concurrent start, port conflict, crash recovery and safe shutdown. [Startup contract](desktop-startup.md) |
| DEP-D1 · macOS | **Partial** | The Apple silicon app and disk image were signed and exercised through install, reopen and upgrade. Complete fresh-account folder selection, physical sleep/wake, notarization, stapling, and Gatekeeper verification of a quarantined download. [Launcher guide](../apps/desktop-macos/README.md) |
| DEP-D2 · Windows | **Partial** | The x64 installer was cross-built. Simulated host and extracted Linux payload tests cover routing, path handling, upgrade and recovery. Complete a standard-user Windows 11 installation, real WSL2 routing, Explorer and Start menu, Docker Desktop, upgrade, uninstall, and production signing. [Windows guide](windows-desktop.md) |
| DEP-D3–D5 · Execution and publication | **Partial** | Target pinning, native credentials, and personal GitHub delivery are merged. The December 5 record includes real Mac executions for all four CLIs and a repeat publication yielding one draft. Repeat with distro-local credentials on Windows. A Windows-only login must fail the WSL check. |
| DEP-D6 · Release qualification | **Partial** | On both packaged hosts, record each CLI's version, mode, credential method, tool event, independent check, and cleanup. Exercise native and supported Docker modes, browser and CLI, a dirty checkout, interruption and recovery, offline patch delivery, and a repeated draft publication at the verified SHA. Record every skipped cell and reason. |

The [desktop acceptance record](desktop-d1-d5-acceptance.md) is the source for historical live results. Those checks preceded the unified Credentials screen. Repeat the complete sign-in, selection, restart and dispatch journey on release candidates before claiming packaged support.

### Hybrid and hosted operation

| ID | Status | Requirement and exit test |
| --- | --- | --- |
| DEP-H0 · Existing worker | **Partial** | Pull transport and remote verification exist. Package enrollment for a pre-provisioned worker, disclose which source leaves the desktop, and prove TLS dispatch, disconnection, cancellation and clean resumption from both desktop clients. |
| DEP-H1 · Controller-only mode | **Partial** | Shared authentication and workspace/project restrictions exist. Add organization sign-in and a hosted mode that prevents controller-side repository commands, local path selection and implicit local execution. Route analysis, planning and verification to qualified workers or explicitly disable them. |
| DEP-H2 · GitHub App | **Partial** | Main can import pinned source, bind installations, consume signed webhooks and publish verified drafts. Qualify the hosted path with restricted repositories and revoked installations. Verify that lost permission blocks access and retry creates one draft. Coordinate with W4-S8. |
| DEP-H3 · Hosted pilot | **Planned** | After H0–H2, prove one workspace on a single persistent controller with TLS, encrypted storage, backups and one outbound worker. From both desktop clients import, approve, execute, verify, publish and recover. Include unauthorized access attempts and a restore drill. |

**Current operating limits.** The [operational store](../packages/persistence/store.ts) uses an atomically written local document. Run one owner per data directory. The [worker transport](../packages/runner-transport/jobs.ts) caps an inline source bundle at 16 MiB and an inline patch at 8 MiB. Select a pilot repository that fits or bring forward DEP-S2. Enrolling a remote worker gives that worker access to transferred source and history. A shared API alone does not isolate jobs from the controller host.

### Managed infrastructure and durability

| ID | Status | Dependency and acceptance target |
| --- | --- | --- |
| DEP-C0 · Portable contracts | **Planned** | Build on D3 and H0. Define build submission, status and cancellation, platform-specific image digests, registry pull, pool capacity and drain. Use the existing Docker [image materializer](../packages/environment-factory/image-materializer.ts) as the reference. |
| DEP-C1 · Managed builds | **Planned** | After C0, build an environment from its lock, record provenance and the platform digest, and have a fresh worker verify that digest. Refuse the wrong platform or changed image. |
| DEP-C2 · Elastic workers | **Planned** | After C0 and H1, enroll with workload identity. Enforce isolation class, quotas, drain, expiry, and idle shutdown. Scale from zero, replace a lost worker, reject stale credentials, and account for every disk and instance on teardown. |
| DEP-C3 · First cloud pilot | **Planned** | Combine H3, C1 and C2 in one clean account boundary. Run a private repository on cold and warm capacity. Record queue and build times, cost, digest and delivered SHA. Repeat after a timeout and confirm a single PR and clean teardown. |
| DEP-S1 · Transactional state | **Planned** | After H1, add hosted PostgreSQL transactions for claims, leases, transitions and durable outbound events. Preserve the desktop store. Test competing claims, duplicate completion, migration, and recovery after a crash between push and PR creation. |
| DEP-S2 · Large artifacts | **Planned** | After H0 and H1, add workspace-scoped object storage and expiring references for bundles, patches, evidence and checkpoints. Transfer above both inline limits. Reject expired, corrupt, oversized and cross-workspace reads. Prove restore and retention cleanup. |
| DEP-S3 · Service recovery | **Planned** | After C3, S1 and S2, lose a controller during dispatch and publication. Reconnect clients, recover durable work once, and restore data, objects and keys to a fresh installation. Measure recovery against agreed time and data-loss objectives before enabling multiple controllers. |

**Provider choice · Decision.** The draft suggests Azure as a candidate. No first provider is committed. Choose one pilot based on account access, identity, private networking, budget, and operator support. The proposed mappings below describe design choices for future adapters.

| Candidate | Image build and registry | Worker pool | Durable services |
| --- | --- | --- | --- |
| AWS | CodeBuild and ECR | EC2 Auto Scaling | RDS PostgreSQL, S3, Secrets Manager and KMS |
| Azure | ACR Tasks and ACR | VM Scale Sets | PostgreSQL Flexible Server, Blob Storage and Key Vault |
| Google Cloud | Cloud Build and Artifact Registry | Compute Engine managed instance groups | Cloud SQL, Cloud Storage, Secret Manager and Cloud KMS |

**Expansion · Decision.** Reuse the same install-to-teardown and restore tests for subsequent providers. Qualify Xcode builds on enrolled Macs and Windows SDK builds on native Windows workers as separate targets. WSL2 qualifies Linux workloads. Kubernetes and multi-organization hosting each require a separate isolation and recovery review.

## Verification and handoff

### Evidence available at this snapshot

| Evidence | Recorded result | What remains unproven |
| --- | --- | --- |
| PR #32 implementation run | 485 repository tests passed, 40 skipped, zero failed. Adapter conformance had 15 passes, 3 skips, zero failures. TypeScript and the production web build passed. | Skipped cases require their own dependencies, credentials, or platform. These results apply to the credentials feature. Wave 4 requires its own run. |
| Credentials regression and browser checks | A separate Chromium flow checked sign-in initiation, adding and testing a synthetic key, saving, reload persistence, and runner isolation. Focused tests covered expiry, revocation, role denial, worker negotiation, execution and planning redaction. | The browser test simulated the terminal launch. It did not perform OAuth or a live provider turn. |
| Desktop acceptance | The [December 5 record](desktop-d1-d5-acceptance.md) identifies actual platform, CLI and delivery checks. | Windows physical-host coverage, release signing and remaining macOS distribution checks are tracked under DEP-D1–D6. |
| Wave 4 | Local code, track commits and test definitions were inspected. | No integrated main-branch test result or production qualification is claimed for these tracks. |

### How to update this document

1. **Pin the revision.** Fetch main and identify the merged commit. Compare local work and open PRs separately. Move a row to Merged only when the behavior and corresponding tests are present on that revision.
2. **Reproduce the baseline.** On a disposable checkout with Node.js 20 or later, Git, npm, Bash and `rg`, run `npm ci`, `npm run typecheck`, `npm run build:web`, `npm test`, `npm run conformance`, and `npm run demo`. Record totals and skip reasons. Provide Playwright and Chromium for browser coverage and check that those tests ran.
3. **Exercise the relevant boundary.** Use [fixture scenarios](../fixtures/README.md) for deterministic regressions. Separately qualify signed packages, Docker, remote execution, live providers, and GitHub in authorized test environments. Capture redacted evidence, versions, OS, runner, and exact output revisions. Live agent runs can incur charges and publication can create external resources.
4. **Check interface changes.** Update the [controller API](openapi.yaml), [model proxy contract](model-proxy.openapi.yaml), and [route coverage test](../tests/openapi.test.ts) where applicable. Exercise old plans, old workers, and credential failure before expanding support.

### Decisions for the next review

- **Desktop release** — Identify owners for the Windows 11 and clean macOS runs, distribution credentials, and any deliberately unsupported release-matrix cells.
- **Agent capabilities** — Decide which SDK and ACP combinations to qualify live. Keep managed delegation opt-in until approval, isolation and conflict tests pass on the integrated revision.
- **Hosted pilot** — Select a workspace, source-transfer policy, identity provider, worker trust model, repository size, and restore target. Decide whether large-object support is a pilot prerequisite.
- **Managed service** — Select a provider and cost ceiling, set recovery-time and data-loss objectives, and agree on evidence required for a second controller. No delivery dates or staffing assignments are assumed.
