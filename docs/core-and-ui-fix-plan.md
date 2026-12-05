# Core and UI fix plan

Goal: a **calm but powerful** Studio. One obvious path for the common job, with every inspector still reachable. The engine is sound; this plan closes the gap between what the product *says* it does and what it *does*, then rebuilds the front end around the user's workflow instead of the system's architecture.

## Status

| Item | State |
|---|---|
| U1 tokens, badges, language | **Done**, dark and light themes |
| U2 visible defects | **Done**; automated clipping check clean at 1024/1280/1440 in both themes |
| C1 verifiers | **Done**; `tests_added` is a warning by decision; legacy names still load |
| C2 network consent | **Done**; offered before dispatch and on a blocked run; consent recorded in the ledger |
| C3 Claude tool policy | **Done**; verified live (the agent runs its own `npm test`) |
| C4 initiative summary | **Done**; `GET /api/initiatives/:id/summary` and `GET /api/attention` return stage, one next action and an attention list |
| C5 planner | **Done (core)**; opt-in per initiative (`decompose`, CLI `--decompose`); a model proposes packages through an installed harness (Pi, else Claude, else Codex) run read-only; validated, with a single-package fallback and a plain-language note. The UI checkbox is not built yet. Verified live: a four-part request became four scoped packages in two layers |
| C6 harness capability honesty | **Done**; `supports.resume` is now false for every adapter (resume always restores the portable checkpoint, and capability output says so); headless harnesses carry `limitations` that Governance shows; finished sessions are evicted once collected or cancelled, keeping the last 20 |
| U7 inspectors | **Done**; Registry actions live in a selected-component panel, Environment Center opens on a plain-language summary with the detail behind a disclosure, Runners states the what-if in words, Governance leads with the harness matrix and a readable policy; Changes, Repositories and Scanners tidied; clipping check clean at 1024/1280/1440 in both themes |
| U3 Launchpad | **Done**; one prompt and a repository picker, everything else under Advanced (including the "Break into steps" checkbox, which sends `decompose`); attention list, recent tasks, one "Ready to run" line, fixtures in a Developer menu |
| U4 Initiative page | **Done**; `#/work/:id[/plan\|run\|review\|deliver]` with a stage stepper, one primary button from `summary.nextAction` (approve starts the run, delivering carries on into remaining steps), Run settings popover, step drawer, optional Layers view |
| U5 navigation | **Done**; Work, Environments, Runners, Settings; old hash routes redirect; the standalone Planning page is removed and Changes, Integration and Cockpit are tabs |
| U6 exception-first Cockpit | **Done**; status line, plain activity feed, pinned approvals and network consent, technical details and raw events on request |
| T1 browser smoke test | **Done**; `tests/ui-flow.test.ts` drives create, approve, run, review, deliver in Chromium (skips if Playwright or Chromium is missing) and checks 1024/1280/1440 in both themes |
| M1 multiple repositories | **Done**; the model planner splits across repositories (each package names one repository; every repository must be covered; cross-repository `dependsOn` is allowed); a step waits for an integrated step in another repository and its brief says what changed there; steps show a repository chip when a task spans repositories. Later steps got shared workspaces and atomic delivery (M2, M3) |
| M2 atomic delivery | **Done**; a task that spans repositories is delivered as one *delivery group*: every repository is prepared and checked first (`process(..., { holdBeforePublish })`), nothing is published unless all of them pass, then patch files and local branches are published before pull requests. If a publication fails, what was published is undone in reverse (local branch restored to its earlier value or deleted, a patch file this delivery created is removed, a draft pull request is closed and its branch deleted through `PullRequestPublisher.rollback`). Delivery records are kept with outcome `rolled-back`, steps return to `IntegrationQueued`, and the group ends `rolled-back`, or `partial` with the exact leftovers when an undo itself fails. Groups persist (`deliveryGroups`) and a group left `publishing` by a restart is finished on startup; one left `preparing` is marked not delivered. A retry of any batch re-runs its group. The Deliver tab and summary say plainly that nothing was delivered and why. Single-repository delivery is unchanged |
| M3 service and client together | **Done**; a step can change several repositories and a step can build against another repository's integrated code. The step runs in one *shared workspace* (a synthetic Git repository with one directory per repository, `workspace-manager/composite.ts`); the whole is verified as one tree, then split into one commit and one change set per repository (`derivedFrom` the whole). Upstream code a step depends on is mounted read-only (changes there are scope violations), so the consumer's tests can import the producer's new code. At delivery each repository's change is re-checked on its own integrated tree — for a step over several repositories, or one that built against mounted code, in a shared workspace with the other repositories as the step left them — and a step is delivered only when every repository's part is, as one atomic group (M2). Before a group publishes, every step that changed several repositories is checked once more with all its repositories exactly as they will be delivered. Comparison workflows (migration, conversion, performance) run inside the repository's directory of a shared workspace; other workflow checks (previews, audits, service checks) still run one repository at a time. A consumer can depend on the mounted producer as a local package (`file:../api`), or on a published version: a step with `spec.publish: { registry, tokenEnv?, tag? }` publishes the repository's package (`integration-engine/registry.ts`, the npm client) after delivery. It is checked when the delivery is prepared (credential present, version unused), published after every repository in the group has been delivered, taken down again if anything later fails, and downstream steps are told the exact `name@version` to install. The registry is named only by the plan; nothing is published without it. It is chosen in the step drawer ("Publish as a package", before the plan is approved; `PUT /api/plans/:id/packages/:pkg/publishing`), which shows the package name and current version and whether the credential variable is set on the server (never its value); a step may publish several repositories' packages (`publish.repositories` picks them; each part lists its own package), the agent's brief tells it to raise the version and the run itself checks that it did (`version_raised`), and the Deliver tab and task summary list what was published. A shared workspace runs on a remote runner as well: it ships through the same source bundle as any remote step and is split per repository when it comes back (`tests/shared-remote.test.ts`). Limits: publishing is npm-protocol only, runs without the repository's own scripts, uses the root `package.json`, and is chosen per step before approval; un-publishing depends on what the registry allows (public npm limits it); a group pushes every repository's branch quietly first and opens pull requests only after all branches are up, so a late failure no longer notifies anyone; the branch can still be seen briefly in the remote (rollback deletes it where the host allows it); the Pi and Codex planners and real GitHub rollback have not been run live in this environment (`npm run live-check -- --harness <claude\|pi\|codex> [--run]` checks the planner and the shared step against a real agent on your machine) |

## Decisions (recorded)

1. **Planner (C5):** Pi supervises reasoning and planning; the platform keeps all durable state (plans, approvals, evidence). This matches the existing `PiSupervisor` contract, whose comment says Pi never holds durable state.
2. **Tool policy (C3):** both. Docker gets a full shell (the container is the boundary); native gets a derived allowlist with web tools denied.
3. **`tests_added` (C1):** warning, never a failure.
4. **Legacy pages (U5):** remove them once the new flow passes the browser smoke test (T1). No "Classic view".
5. **Theme:** dark and light, switchable, defaulting to the system setting.

## Basis

Findings come from running the system, not only reading it. Typecheck clean; conformance 14/14; `npm test` 36 pass and 9 skipped (3 initial failures were only missing `bwrap`). The scripted demo ran through every integration gate and left the user's dirty checkout untouched. A real Claude run succeeded and was independently verified. Not exercised: Docker, remote runners, Codex App Server, RKP, OpenCode and Pi.

## Principles

1. **One path, many doors.** The common flow is *describe → review plan → run → check evidence → ship*. Everything else is an inspector behind it.
2. **Say what is true.** A label never claims more than the check proves.
3. **Needs-you first.** The UI shows what requires a human decision before anything else.
4. **No silent policy loosening.** Making a blocked path easy must not weaken the default security posture.
5. **Raw detail on demand.** IDs, tokens, digests and event types stay available but are not the default view.

## Summary of work

| # | Item | Area | Size | Phase |
|---|---|---|---|---|
| C1 | Rename or strengthen the three weak verifiers | Core | S–M | 1 |
| C2 | Guided consent for the blocked default network | Core + UI | M | 1 |
| C3 | Claude harness tool policy so the agent can run tests | Core | M | 1 |
| C4 | Server-derived initiative summary and next action | Core | M | 2 |
| C5 | Model-assisted plan decomposition | Core | L | 4 |
| C6 | Harness capability honesty and cleanup | Core | S | 5 |
| U1 | Design tokens, three-tone badges, plain-language states | UI | S–M | 0 |
| U2 | Visible defects (truncation, clipping, overflow) | UI | S | 0 |
| U3 | Simplify the Launchpad to a prompt and repo picker | UI | M | 2 |
| U4 | Initiative page with stage stepper and one primary action | UI | L | 3 |
| U5 | Navigation cut to four destinations | UI | S–M | 3 |
| U6 | Cockpit built around exceptions | UI | M | 3 |
| U7 | Inspectors: Registry, Runners, Environment, Governance | UI | M | 5 |
| T1 | Browser smoke test for the full flow | Test | M | 3 |

Sizes: S under a day, M one to three days, L about a week.

---

## Phase 0: Quick wins (no behaviour change)

### U1. Tokens, badges and language
- **Problem.** Six badge colours, borders on everything, 13.5px dense text, a blue-to-purple brand mark. State names leak raw (`IntegrationQueued`, `AwaitingApproval`, `Provisioning`). Spec section numbers (§21.2, §42, §10) and internals (`fencing token`, `heuristic-supervisor (Pi SDK not configured)`) appear in the UI.
- **Change.**
  - `apps/studio-web/src/styles.css`: one accent (desaturated sage or teal, taken from `docs/IMG_2999.jpeg`), surfaces separated by spacing and tone rather than borders, 15px base, 1.6 line height, 24px card padding. No card inside a card.
  - `apps/studio-web/src/ui.tsx`: replace the `TONE` map with three semantic tones: *neutral*, *needs you* (warm), *done* (sage). Running is a subtle pulse, not a colour. Add `humanState()` mapping every state to a plain phrase ("Ready to integrate", "Waiting for you", "Starting").
  - Remove `§` references and mechanism subtitles from page copy; keep them in `docs/`.
- **Done when.** No raw PascalCase state is visible anywhere; a screenshot pass shows at most three badge colours; no `§` string in `apps/studio-web/src`.

### U2. Visible defects
- Header selects truncate their labels ("Default netwc", "Automatic run", "Repository defau"). Move network and runner choices out of the Planning header into a "Run settings" popover (`views/Planning.tsx`).
- Launchpad repository checklist is clipped mid-row by `maxHeight: 170` (`views/Launchpad.tsx`). Make it a scrolling list with a visible filter.
- Runner table overflows and cuts off the Security column (`views/Runners.tsx`); wrap or drop to a detail drawer.
- Sidebar footer wraps awkwardly; show one status line and put detail in a tooltip.
- **Done when.** Screenshots at 1280, 1440 and 1024 wide show no clipped or truncated control text.

---

## Phase 1: Make the core tell the truth and unblock the first run

### C1. Verifiers that mean what they say
`packages/verification-engine/verify.ts`

| Today | Problem | Change |
|---|---|---|
| `new_tests_pass` | Passes on exit code 0 alone; adds no test and still passes | Keep as `tests_pass`. Add a separate `tests_added` check: the diff must add or change a file matching the repository profile's test globs. |
| `no_new_critical_findings` | Five secret regexes on added lines, shown as "critical findings" | Rename to `no_secrets_added`. Broaden patterns, or run a scanner as a registry component. |
| `api_contract_conformance` | Only checks `shared/contracts/` was not touched | Rename to `contracts_untouched`. Real conformance (for example an OpenAPI diff) is a later verifier. |

- Update `supervisor.ts` defaults and `registries/skills/skills.yaml`, and keep a one-release alias so persisted plans still load.
- Existing approved plans pin criterion names in `acceptance`; migration must not invalidate the plan digest silently.
- **Done when.** A feature run that adds no test fails `tests_added`; the UI shows the new names; old plans load; verifier tests cover pass and fail for each.

### C2. Guided consent for the blocked default
- **Problem.** On a machine without Docker the default `restricted` network profile cannot bind to the native runner (`runner-registry.ts:39-40`, `runtime-planner.ts:48`). Dispatch fails with "no eligible runner satisfies the mandatory constraints", and the fix is a header dropdown most users will not find.
- **Constraint.** `registries/policies/default.yaml` sets `defaultNetwork: restricted`, and `access.ts:107` already requires extra rights for non-restricted dispatch in shared mode. Do not change the default.
- **Change.**
  1. The planner or engine returns a structured block: `{ reason, remedy: { network: "approved-registry" }, plainText }`.
  2. The UI renders one confirmation: "This machine can't restrict network access. Run with registry-only access?" with a single button.
  3. Consent is recorded in the ledger and subject to the existing role check in shared mode.
  4. Surface the same block at plan time, before approval, not after a failed dispatch.
- **Done when.** A first-time local user reaches a running agent with one confirmation and no dropdown; shared mode still requires approver rights; the ledger shows the consent.

### C3. Let the Claude agent run its own tests
`adapters/harness-claude/index.ts:15`

- **Problem.** `--permission-mode acceptEdits` in headless mode blocks Bash. In the test run the agent reported it could not run `npm test` and wrote files blind. The platform's verifier still caught correctness, but the agent cannot iterate on failures.
- **Change.** Choose the tool policy by runtime:
  - Docker (isolated): allow Bash within the workspace.
  - Native or bwrap: scoped `--allowedTools` derived from the work package (the `verifyCommand` executable, read-only git, file tools), with network tools denied.
  - Longer term: the Agent SDK integration (already named as "preferred") for real approval bridging, so a human can approve a command from the Cockpit.
- Extend `buildArgs(prompt, cwd, runtime)` (Codex already takes `runtime`; Claude, OpenCode and Pi ignore it).
- **Done when.** A real run executes `npm test`, observes a failure, and fixes it within one attempt; a test asserts the allowlist contents per runtime; a denied command appears as an approval card in the Cockpit.

---

## Phase 2: Give the UI something simple to stand on

### C4. Server-derived initiative summary
- **Problem.** Every view stitches together plans, executions, batches and readiness on the client. A guided flow needs one answer to "where is this initiative and what is the next action?".
- **Change.** `GET /api/initiatives/:id/summary` returns `{ stage: plan | run | review | deliver | done, nextAction: { label, endpoint, body } | null, attention: [ { kind, text, link } ], packages: [ { id, title, humanState } ] }`, derived from existing state in `apps/control-plane/src/routes.ts`. Add `GET /api/attention` for the cross-initiative inbox.
- **Done when.** The initiative page can be built with no client-side state reconstruction; unit tests cover each stage transition using the fixture demo.

### U3. Launchpad becomes a front door
`apps/studio-web/src/views/Launchpad.tsx` (209 lines, 12 or more fields)

- Primary surface: one prompt box ("What should change?") and a repository picker. Task type is inferred (the planner already supports this).
- Everything else (acceptance command, preview path and build, verification JSON, target repository and branch, RKP and model options, fix-workflow probes) moves into an **Advanced** disclosure, shown only for the relevant task type.
- Replace the four count tiles with an "Needs your attention" list from `GET /api/attention`.
- Move "Load conformance fixtures" and "Run UI preview fixture" into a developer menu or the empty state. The primary header action is "New task", not "Open Environment Center".
- Harnesses and local runner become a single "Ready to run" line with details on click.
- **Done when.** A task can be created with two inputs; the advanced path loses no current capability; fixtures are reachable but not prominent.

---

## Phase 3: The workflow spine

### U4. The Initiative page
Replaces the first three nav items' roles for day-to-day work.

- A stage stepper: **Plan → Run → Review → Deliver**, driven by `summary.stage`.
- Exactly one primary button from `summary.nextAction`: "Approve plan", then "Start", then "Integrate", then "Deliver". It advances automatically on success; today Dispatch reloads in place and Integrate jumps to a different page.
- Work packages as a simple list with plain states and one line each. The dependency canvas becomes an optional "Layers" view.
- Per-package detail is a drawer: objective, scope, acceptance, attempts. The nine key/value rows move behind "Details".
- Run settings (network, runner, harness override) live in a popover on the primary button, defaulting to automatic.
- Routing: add `#/work/:id`; keep old hash routes as redirects so links in the docs and ledger still work.

### U5. Navigation
`apps/studio-web/src/main.tsx` (the `NAV` array)

- **Work** (default), **Environments**, **Runners**, **Settings** (registry, scanners, policy, governance).
- Cockpit, Changes & Evidence and Integration & Delivery become tabs inside an initiative, not top-level destinations.
- Registry and Governance overlap today; merge them under Settings.

### U6. Cockpit built around exceptions
`apps/studio-web/src/views/Cockpit.tsx`

- Default view: a status line ("Running, 3 of 5 checks passed"), a short plain-language activity feed, the steer box, and any pending approval or question pinned at the top.
- Collapse lease, fencing token, session, checkpoint, runtime and environment revisions into "Technical details".
- Execution list shows "WP-01 Farewell helper", not `EXEC-MX9VV7M910F598`.
- Keep the raw event stream as a toggle.

### T1. Browser smoke test
- No UI test exists. Add a Playwright test that uses the `demo` workflow and the fixture harness to drive the *new* flow end to end: create, plan, approve, start, integrate, delivered.
- Add a screenshot check at three widths to catch the truncation regressions from U2.
- **Done when.** The test runs in `npm test` without network or credentials.

---

## Phase 4: Make the planner plan

### C5. Model-assisted decomposition
`packages/planning-engine/supervisor.ts`

- **Problem.** `HeuristicSupervisor` creates one work package per repository with `writable: ["**"]` and the objective copied verbatim. The layered, parallel plan seen in the UI exists only for the scripted `demo` playbook. A four-part request became one package. Scope validation and conflict detection are inert for real work.
- **Approach.**
  1. Add a `ModelSupervisor` implementing the existing `PiSupervisor` contract. Keep `HeuristicSupervisor` for conformance and fallback.
  2. Run planning as a **read-only analysis package** on the existing report pipeline. It outputs a proposed plan as JSON (packages, scope globs, dependencies, acceptance), reusing the findings machinery and the repository knowledge (RKP) inventory.
  3. **Validate before it reaches the user:** schema check, every scope glob resolves inside the repository, protected paths respected, dependency graph acyclic (`layerPlan` already throws), conflicts computed by `detectScopeConflicts`.
  4. Human approval stays mandatory. The plan shows the rationale, and on validation failure it falls back to the single-package plan with an explicit "could not decompose" note.
- **Done when.** The four-part request yields at least two scoped packages with sensible dependencies; scope checks catch an out-of-scope edit on a real run; the fallback is exercised by a test; the planner label reads plainly in the UI.

---

## Phase 5: Hardening and polish

### C6. Harness capability honesty
- `adapters/harness-claude/index.ts` declares `resume: true`, but `CliHarnessAdapter.resume()` never uses the provider session reference and always rehydrates from the portable checkpoint. Either implement provider-native resume or set the capability to false.
- OpenCode and Pi use the same headless pattern; apply C3's tool policy approach or document the limitation in capability output.
- `CliHarnessAdapter` keeps every session and its event array forever; add eviction once a session is collected.

### U7. Inspectors
- **Registry:** 54 rows with two transition buttons each is 116 controls. Show transitions on row hover or in a drawer.
- **Environment Center:** default to a summary (proposed runtime, ready or not, pending approvals); keep the eight-layer breakdown, candidates and artifacts as tabs.
- **Runners:** capacity estimator as a simple what-if with the result in words.
- **Changes & Evidence, Governance, Repositories:** only skimmed so far. Review them against the same principles before changing.

### Deployment qualification (unchanged from `harness-implementation-plan.md` item 5)
Docker services, remote runners, Codex App Server, RKP and forge publication each need a provisioned target and integration coverage. The nine skipped tests are the starting list.

---

## Sequencing and PR slicing

```
U1 ─┬─> U2
    └─> C1 ─┬─> C4 ─┬─> U3 ─> U4 ─> U5 ─> U6 ─> T1
       C2 ──┘       │
       C3 ──────────┴──────────────────> C5 ─> C6, U7
```

- **PR 1:** U1 and U2. Visual only, safe to review by screenshot.
- **PR 2:** C1. Core, with a plan-migration test.
- **PR 3:** C2 and C3. Both unblock a real first run; ship together so a new user can complete a task.
- **PR 4:** C4 and U3.
- **PR 5:** U4, U5, U6 and T1, behind a `#/work` route while the old pages still work.
- **PR 6:** remove the superseded pages once T1 passes.
- **PR 7+:** C5, then C6 and U7.

Each PR keeps `npm test`, `npm run typecheck` and `npm run conformance` green.

## Risks

- **Plan migration (C1).** Renaming criteria changes the approved-plan digest. Alias old names and test loading a plan saved before the change.
- **Tool policy (C3).** Allowing Bash on a native runner is a trust decision. Scope by runtime and log every allowed command to the ledger.
- **Planner quality (C5).** A model can propose a plausible but wrong decomposition. Validation and human approval are the guardrails; do not auto-approve.
- **Navigation change (U5).** Docs, ledger entries and the CLI link to existing hash routes. Keep redirects.
- **Scope creep in U4.** It is tempting to rebuild every view at once. Ship the initiative page first and migrate inspectors afterward.

## Decisions needed

1. **Planner source (C5).** Is the Pi SDK available, or should the model supervisor run through an installed harness such as Claude?
2. **Native tool policy (C3).** Is a derived allowlist acceptable on native runs, or must anything with shell access require Docker?
3. **`tests_added` (C1).** Hard failure for every feature run, or a warning that an approver can override?
4. **Legacy pages (U5/PR 6).** Remove them after the new flow passes T1, or keep them behind a "Classic view" link for a release?
5. **Theme.** Dark only, as now, or add a light theme while the tokens are being rewritten?
