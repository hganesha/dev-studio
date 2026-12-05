# Prompt plan: configurable planning and dispatch prompts

Today every prompt the platform sends to a model is built in TypeScript as an array of strings joined with `\n`, with the wording mixed into the branching logic. To change a word you have to edit code, restart, and run the tests. Nothing records which wording produced a plan or a run. This plan moves the prompts into versioned templates kept outside the code. They can be edited, previewed, trialled and compared from the Studio, and every plan and run records the exact prompt it used.

## 1. What exists today

### 1.1 Inventory

| ID (proposed) | What it is | Where | Sent to | Notes |
|---|---|---|---|---|
| `planning.decompose` | Planning prompt: split a request into work packages, with the JSON reply contract | [plan-proposer.ts:42](../packages/planning-engine/plan-proposer.ts:42) `planningPrompt()` | Pi / Claude / Codex, headless and read-only ([plan-proposer.ts:123](../packages/planning-engine/plan-proposer.ts:123)) | Single-repository and multi-repository branches. File listing capped at 300 paths (one repository) or 150 per repository ([:45](../packages/planning-engine/plan-proposer.ts:45)). `maxPackages` comes from `MAX_PACKAGES = 8` in [plan-validation.ts:11](../packages/planning-engine/plan-validation.ts:11) |
| `planning.package-objective` | Suffix added to each proposed package's objective: "This is one part of a larger request…" | [model-supervisor.ts:118](../packages/planning-engine/model-supervisor.ts:118) | Becomes part of the task brief | Small, but it shapes how agents treat scope |
| `dispatch.task-brief` | Task brief rendered from the context bundle: objective, workspace layout, publishing, scope, approved procedures, dependency inputs, repository knowledge, acceptance criteria, fix/audit/report deliverables, preview, steering, rules, continuation | [base.ts:22](../adapters/harness-common/base.ts:22) `renderTaskBrief()` | Every coding harness | About 20 conditional sections, and the most important prompt. Rendered **three** times, see §1.3 |
| `dispatch.launch-wrapper` | "The full task brief is also available at .devstudio/TASK.md." | [base.ts:144](../adapters/harness-common/base.ts:144) | CLI harnesses (Claude, OpenCode, Pi, Codex exec) | |
| `dispatch.codex-report-suffix` | "Return the report as raw JSON in your final reply…" | [harness-codex/index.ts:164](../adapters/harness-codex/index.ts:164) | Codex exec, report workflows only | Harness-specific |
| `dispatch.services-note` | "## Isolated services" block added to TASK.md | [engine.ts:367](../packages/workflow-runtime/engine.ts:367) | TASK.md file only, **not** the CLI prompt | The CLI prompt and TASK.md already differ |
| `criteria.help` | One-line meaning of each acceptance criterion | [verify.ts:37](../packages/verification-engine/verify.ts:37) `CRITERION_HELP` | Inside the task brief | Also shown in the UI |
| Skill procedures | Step lists per workflow (`workflow.feature`, `workflow.fix`, …) | [registries/skills/skills.yaml](../registries/skills/skills.yaml) | Inside the task brief ("Approved procedures") | **Already data.** Versioned, digested and locked into the plan through `skillLock`. This is the pattern to copy |

Not prompts, so out of scope (they are deterministic code, not text sent to a model): workflow detection by regex ([supervisor.ts:43](../packages/planning-engine/supervisor.ts:43)), failure classification, agent selection, and harness flags such as allowed tools and sandbox mode.

Knobs that exist today: `DEVSTUDIO_PLANNER_HARNESS` (pin or turn off the planner) and `DEVSTUDIO_PLANNER_TIMEOUT_MS`. Nothing else about the prompts can be changed without editing code.

### 1.2 Problems

1. **Wording is tied to logic.** `planningPrompt` and `renderTaskBrief` compute values (truncation, `many`, criterion text) and lay out text in the same expression. You cannot change one sentence without reading TypeScript.
2. **No provenance.** A plan records only `planner: "model-supervisor via claude"`. The planning prompt that was sent and the raw reply are not stored anywhere, so a plan cannot be reproduced, and a bad split cannot be traced back to its wording. Runs store the context bundle, but not the rendered prompt or which version of the wording was used.
3. **No safe test loop.** The only way to try new wording is to edit the code and run `npm run live-check` or a full initiative. You cannot preview, compare variants, or run the planner against an existing initiative without creating a plan.
4. **The brief is rendered three times, from two places.**
   - TASK.md is rendered on the control plane ([engine.ts:367](../packages/workflow-runtime/engine.ts:367)).
   - The CLI prompt is rendered again in `prepare()`, locally ([engine.ts:420](../packages/workflow-runtime/engine.ts:420)) or **on the remote runner** ([worker.ts:96](../apps/runner-daemon/src/worker.ts:96)).
   - Codex App Server renders a third variant ([app-server.ts:130](../adapters/harness-codex/app-server.ts:130)).

   Once the wording is configurable, a remote runner running an older build, or holding a different template, would send text that differs from the TASK.md the control plane wrote.
5. **A rule promises something no prompt does.** `classifyFailure` says a scope violation retries "with reinforced scope instructions" ([supervisor.ts:80](../packages/planning-engine/supervisor.ts:80)), but no prompt changes on retry. Tunable prompts make this easy to add (see §4.6).

## 2. Goals and non-goals

Goals
- Edit any prompt's wording from the Studio without a code change or restart.
- Preview the rendered prompt against realistic contexts before saving.
- Trial a draft prompt against a real initiative without creating a plan or a run.
- Compare variants: plans and runs produced with different prompt revisions, side by side.
- Every plan and run records the prompt revision and digest it used, and the rendered text, so you can reproduce it and audit it.
- Defaults stay in git, reviewed like code. The first step changes no output byte for byte.

Non-goals
- Prompt text owned by a repository (for example `.devstudio/prompts/` in a customer repository). Repository content is untrusted ([base.ts:47](../adapters/harness-common/base.ts:47) says as much), and AGENTS.md already covers repository conventions.
- Automatic prompt optimisation. This plan builds the test loop; tuning stays manual.
- Moving output parsing (plan validation, findings schema) out of code.

## 3. Design

### 3.1 Split shaping from wording

For each prompt, code keeps a **view builder**. It computes every derived value: truncated path listings, `many`, criterion descriptions, upstream notes, report delivery mode. The **template** only lays text out. Each template gets a typed, documented variable set, which the UI shows as a variable panel.

```ts
// packages/prompts/views.ts
export function planningView(i: PlanningInput, params: { pathLimitSingle: number; pathLimitMulti: number }): PlanningView
export function taskBriefView(ctx: AgentContextBundle, opts: { reportDelivery: "file" | "reply"; services?: ServiceNote[] }): TaskBriefView
```

Template engine: **Mustache** (`mustache` npm package, no dependencies, logic-less). It has sections (`{{#many}}…{{/many}}`), lists (`{{#repositories}}`), inverted sections, and partials (`{{> rules}}`). It cannot run code, which matters because people edit the templates in a browser. Turn off HTML escaping, since prompts are plain text. The repository's own `renderTemplate` ([component-registry.ts:37](../packages/environment-factory/component-registry.ts:37)) is plain replacement, and it is too weak for the brief's conditionals.

### 3.2 Locked and tunable fragments

Some text is a contract that code depends on. If an edit drops it, things break or safety is lost:

| Locked fragment | Why |
|---|---|
| `planning.output-contract`: the JSON reply shape, the ID format and the allowed `acceptance` names | `parseProposalText` / `validateProposal` parse exactly this |
| `planning.read-only`: "read-only checkout… do not modify… do not run commands" | Safety. The sandbox enforces it as well, but the model should be told |
| `brief.scope`: the writable and protected lists | Scope verification enforces it. The agent must see the exact globs |
| `brief.rules`: work only in the workspace, do not push or open PRs, do not modify protected paths | Safety |
| `brief.deliverable`: the report JSON shape (`reviewedPaths`, `findings`, …) and the audit `controls` shape | The verifier parses it |

Locked fragments ship as partials that code owns: they are seeded from git and read-only in the UI. Tunable templates must include them. Saving is rejected if a required partial (`{{> output_contract}}` and so on) is missing. Everything else can be tuned: the framing, the splitting guidance, how dependencies are explained, section order, emphasis and examples.

### 3.3 Storage

The same two layers the component registry already uses (seed YAML in git plus a JSON overlay in the data directory, with an audit trail, [component-registry.ts:48](../packages/environment-factory/component-registry.ts:48)):

```
registries/prompts/                      # seeds, in git, reviewed like code
  planning.decompose.md                  # front matter + Mustache body
  planning.package-objective.md
  dispatch.task-brief.md
  dispatch.launch-wrapper.md
  dispatch.codex-report-suffix.md
  partials/planning.output-contract.md   # locked
  partials/brief.rules.md                # locked
  …
  criteria.yaml                          # CRITERION_HELP moved here
.devstudio-data/prompts.json             # overlay: revisions, active pointers, variants, audit
```

Seed front matter:

```yaml
---
id: dispatch.task-brief
version: 1.0.0
description: Task brief every coding agent receives (CLI prompt and .devstudio/TASK.md)
view: taskBrief                 # which view builder supplies the variables
requiredPartials: [brief.scope, brief.rules, brief.deliverable]
params: {}                      # tunable numbers, e.g. planning: { pathLimitSingle: 300, pathLimitMulti: 150 }
---
```

Overlay model (stored as part of the existing document store, or as a sibling file like the registry overlay):

```ts
interface PromptRevision {
  promptId: string; revision: number;            // 0 = seed
  body: string; params: Record<string, number | string>;
  digest: string;                                 // digestOf({ body, params, partials })
  basedOn: number; note: string; author: string; createdAt: string;
}
interface PromptState {
  revisions: Record<string, PromptRevision[]>;   // by promptId, append only
  active: Record<string, number>;                // promptId → revision used by default
  variants: Record<string, Record<string, number>>; // promptId → { "terse": 3, "examples": 5 } named for trials
  audit: { at: string; promptId: string; action: "save" | "activate" | "revert"; revision: number; actor: string }[];
}
```

Revisions are immutable and saving always appends. "Revert to seed" means activating revision 0, so history is never lost. When the git seed changes (its `version` goes up) and the active revision is an overlay revision based on the older seed, the UI flags it as **stale**, so overrides do not silently hide upstream improvements.

Headless override for scripts and CI: `DEVSTUDIO_PROMPTS_DIR=<dir>` replaces seeds file by file. `npm run live-check` can then compare wording without the UI.

### 3.4 Resolution and pinning

Which revision a call uses, highest precedence first:
1. An explicit pin on the request (a trial, or a variant chosen on the initiative or dispatch, see §4.5)
2. `active[promptId]` in the overlay
3. The seed

**When each prompt is fixed**
- `planning.*` resolves when the plan is made. The plan records `promptRefs: [{ id, revision, digest }]` and stores the **rendered prompt and the raw model reply** as content-addressed artifacts (`artifacts.putText`). This closes the provenance gap in §1.2(2).
- `dispatch.*` resolves at dispatch. It does not come from plan approval: a plan approves *what* is done, and the brief is platform wording for *how* it is said. The locked fragments keep the safety-relevant parts fixed. The execution records `promptRefs` too.
- The **brief is rendered once**, on the control plane, during Hydrating. The rendered text goes into the context bundle as `renderedBrief` (with its `promptRef`). It is written to TASK.md, and `prepare()` (local or remote, [worker.ts:96](../apps/runner-daemon/src/worker.ts:96)) uses it instead of rendering again. Harness-specific text (the launch wrapper, the Codex report suffix) is a separate small template that is also resolved on the control plane and sent in the job. Remote runners then never need the prompt registry, and TASK.md and the CLI prompt cannot drift apart. The services note becomes part of the brief template, so the CLI prompt gets it too.

### 3.5 API

All writes require a human `studioIdentity` (the same gate as the registry routes). Agents may not change prompts, just as they may not certify components.

| Method | Route | Purpose |
|---|---|---|
| GET | `/api/prompts` | List: id, description, where used, active revision, seed version, stale/modified flags |
| GET | `/api/prompts/:id` | Seed, revisions, active, variants, variable schema, required partials |
| POST | `/api/prompts/:id/render` | Render a **draft** body/params against a sample context (§4.2). No model call, no save |
| POST | `/api/prompts/:id/revisions` | Save a new revision `{ body, params, note, basedOn }`. Runs validation (§3.6) |
| POST | `/api/prompts/:id/activate` | `{ revision }`. Revision 0 reverts to the seed |
| PUT | `/api/prompts/:id/variants/:name` | Name a revision for trials |
| POST | `/api/prompts/planning.decompose/trial` | Run the planner with a draft or revision against an existing initiative's snapshot. Returns the rendered prompt, raw reply, validation result and layers. **Nothing is persisted as a plan** (§4.3) |
| GET | `/api/prompts/:id/usage` | Plans and executions that used each revision, for comparison |
| POST | `/api/prompts/:id/export` | "Export as seed": write a saved revision to `registries/prompts/<id>.md` with its version raised, for a pull request (§7 Q1) |
| GET | `/api/initiatives/:id/plan-revisions` | Every plan revision of a task with the planning prompt it was made from (§4.5) |

CLI mirrors: `npm run cli -- prompts list|show|render|diff|trial|export`.

### 3.6 Validation on save

A save is rejected unless every check passes:
1. It parses as Mustache, and every tag refers to a known variable or partial of its view (no typos that render as empty strings).
2. Every `requiredPartials` entry is present.
3. It renders without error against every built-in sample context (§4.2). For planning, the rendered prompt still contains the output contract text exactly.
4. A size limit applies, for example a rendered brief of 64 KiB or less for the largest sample, so that a pasted file cannot blow up every run.
5. `params` stay within bounds (`pathLimitSingle` ≤ 1000; the package count is not a parameter, because `MAX_PACKAGES` stays in code since validation enforces it).

## 4. Studio UI

### 4.1 Settings → Prompts tab

Add a fourth tab to [Settings.tsx](../apps/studio-web/src/views/Settings.tsx) next to Repositories, Registry and scanners, and Governance.

- **List:** one row per prompt with its name, where it is used (Planning / Dispatch / Harness), active revision, and a badge: *Default*, *Modified* or *Stale*.
- **Editor:** the template body in a monospace editor on the left, with locked partials shown inline as read-only chips. The right side has tabs:
  - **Preview:** the rendered result for a chosen sample context. It refreshes as you type (debounced `POST …/render`).
  - **Variables:** every variable and section the view provides, with its type and an example value.
  - **Diff:** compared with the active revision or the seed.
  - **History:** revisions with author, note and how many plans and runs used each; *Activate* and *Name as variant*.
- **Save:** requires a note. Validation errors appear inline. Saving does not activate the revision; activating is a separate, deliberate click.

### 4.2 Sample contexts for preview

Previews need realistic input without a live repository. Ship named samples built from the existing fixtures:
- Planning: single repository (`node-service`), multi-repository (customer-platform service and web), a large repository (to check truncation).
- Brief: feature, fix (with probe), review report (file and reply delivery), audit, shared multi-repository step, step with upstream dependency and published package, continuation from a checkpoint with steering.

You can also pick **"From a real plan / execution…"** to render against an existing initiative's snapshot or a stored context bundle. These are the same cases the golden tests use (§5, phase 0), so the UI preview and the tests cannot drift apart.

### 4.3 Trial planning without making a plan

The planning prompt editor has a **Try it** panel: pick an initiative and a harness, then run. The panel shows the rendered prompt, the raw reply, the `validateProposal` result (or rejection reason), and the resulting packages and layers drawn with the existing layer canvas. It warns that the trial uses model tokens and can take up to the planner timeout. It reuses `HarnessPlanProposer` unchanged, which is already read-only and sandboxed.

### 4.4 Comparison

From History, choose two revisions and **Compare on initiative X**. The trial runs once with each revision and shows the two package lists side by side: package count, layers, scope overlap and any rejections. Running each side several times (N) shows how stable the output is, since one model sample is noisy.

### 4.5 Variants on real work

- In the initiative's **Analyse & plan** advanced options, a "Planning prompt" selector (Active / named variant). The plan records it, and re-planning with a different variant creates a new plan revision you can compare with the existing one.
- In the **Dispatch** advanced options, a "Brief" selector, recorded on the execution.
- Plan tab: a *Planner prompt* disclosure next to the `Planner:` chip ([PlanTab.tsx:205](../apps/studio-web/src/views/PlanTab.tsx:205)) shows the rendered prompt, the raw reply and the revision.
- Agent Cockpit / Changes & Evidence: the brief revision and the rendered brief go into the evidence bundle.

### 4.6 Retry wording (optional, small)

Add an optional `dispatch.retry-note` template. It renders into the brief when an attempt follows a classified failure (`scope`, `implementation`), and finally does what `classifyFailure` already claims. It is tunable like the others.

## 5. Delivery phases

Each phase can ship on its own and ends with a check that shows it is done.

**Phase 0: pin today's output (tests only).**
Add golden tests that render `planningPrompt` (single, multi, truncated) and `renderTaskBrief` (all of the cases in §4.2) and compare each against a checked-in snapshot.
*Done when:* the snapshots are committed and `npm test` passes.
*Status:* done (with phase 1).

**Phase 1: extract to templates, byte-identical.**
New `packages/prompts/`: the registry (loads the seeds, resolves revisions), the view builders and the Mustache renderer. Move all eight items from §1.1 into `registries/prompts/`. `planningPrompt` and `renderTaskBrief` become thin calls into it. No overlay and no UI yet.
*Done when:* the phase 0 golden tests pass **unchanged**, and the existing `tests/model-planner`, `multi-repo`, `shared-workspace` and `publish-setup` tests pass.
*Status:* done. `packages/prompts/` and `registries/prompts/` hold all eight items.

**Phase 2: provenance, and rendering the brief once.**
`promptRefs` on `ExecutionPlan` and `ExecutionAttempt`. The rendered planning prompt and raw reply are stored as artifacts. The brief is rendered once during Hydrating and carried in the bundle, and `prepare()` on local and remote runners uses it. The services note is included in the CLI prompt. The Plan tab disclosure and an evidence entry show it.
*Done when:* a plan shows its prompt and reply; a remote-runner test shows TASK.md and the CLI prompt are identical; replaying a stored planning prompt reproduces the request byte for byte.
*Status:* done; `tests/prompt-provenance.test.ts` covers the checks. How it was built:
- Plans carry `promptRefs` and `planningArtifacts` (the rendered prompt and the raw reply as content-addressed artifacts). The planner fallback records the prompt with no reply. `GET /api/plans/:id/planner-prompt` serves the Plan tab's "Planner prompt" disclosure.
- `renderDispatchBrief` (`packages/prompts/dispatch.ts`) renders the brief, services note, launch wrapper, the Codex report suffix and the retry note once on the control plane during Hydrating. The result travels in the bundle as `renderedBrief`. TASK.md, `prepare()` in `harness-common/base.ts`, the Codex App Server and the remote runner's `launch` job all use it. A remote runner refuses a launch job without one, so an older control plane is caught instead of being silently re-rendered. The Codex report suffix is swapped in Codex `prepare()`, not `buildArgs`.
- Each attempt records the refs of all five dispatch templates, and the brief is stored as an artifact (`briefRef`, shown in the evidence bundle). A retry or checkpoint resume renders with the revisions pinned by the attempt it continues, so editing a prompt mid-run never changes a running package's wording. Only a fresh dispatch resolves the active revision.
- `dispatch.retry-note` (§4.6) is filled from stored state only: the ledger's failure classification (scope or implementation) and the previous evidence's scope and acceptance checks. The engine retry block is unchanged.

**Phase 3: overlay and API.**
Overlay persistence, revisions, active pointers, variants, audit, validation (§3.6), the routes in §3.5 and the CLI commands. `DEVSTUDIO_PROMPTS_DIR` override.
*Done when:* API tests cover save → activate → dispatch-uses-it → revert. Saves with a missing required partial, unknown variable or oversize output are rejected. A non-human identity is refused.
*Status:* done; `tests/prompt-api.test.ts` covers the checks. How it was built:
- `PromptStore` (`packages/prompts/store.ts`) keeps the overlay in `<dataDir>/prompts.json`: append-only revisions (revision 0 is the seed), active pointers, named variants and an audit list. A save never activates. Activating revision 0 reverts to the seed. A corrupt file is an error, never a silent revert.
- Reading (`GET /api/prompts`, `GET /api/prompts/:id`, `GET …/usage`) and `POST …/render` need any authenticated non-runner identity when access control is on. They stay open on the loopback edition without an auth file, like every other route. Saving, activating and naming variants need an approver or admin, and the actor must be a person: agents and runners get 403. Each change is a ledger event (`prompt.revision.saved`, `prompt.activated`, `prompt.variant.named`).
- `POST …/render` takes a draft body or a saved revision or variant, and a sample (the same contexts as the golden tests, `packages/prompts/samples.ts`) or a stored execution (task brief only).
- CLI: `npm run cli -- prompts list|show|render|diff`. `DEVSTUDIO_PROMPTS_DIR` replaces seed template files one by one. It refuses unknown files, and partials stay code-owned.
- Deferred to phase 5: `POST /api/prompts/:id/trial` and the comparison view. `GET /api/prompts/:id/usage` (plans and executions per revision) is already in place for phase 5 to build on.

**Phase 4: Settings → Prompts UI.**
The list, editor, live preview, variables, diff and history from §4.1–4.2.
*Done when:* a UI-flow test edits the brief, previews it, saves, activates, dispatches the node-service demo with the fixture harness, and finds the new wording in TASK.md and the evidence.
*Status:* done; `tests/prompt-ui-flow.test.ts` (Playwright; it skips where Playwright or Chromium is missing) covers the check. How it was built:
- `apps/studio-web/src/views/Prompts.tsx`, the fifth Settings tab. The list shows each prompt under a plain name (Planning prompt, Task brief, …) with where it is used, the revision in use and a *Default*, *Modified* or *Stale* badge.
- The editor has the wording on the left and Preview, Variables, Changes and History tabs on the right. Locked partials are read-only chips under the wording; each opens to show its text, and a missing required one is flagged before saving. Tunable numbers (the path limits) have their own fields with their bounds.
- Preview re-renders 350 ms after typing stops (`POST …/render`) and lists the save-time problems as you type. It renders for the named samples in `packages/prompts/samples.ts` (the golden-test cases), "From a real task…" for the planning prompt (`render` takes `initiativeId` and reads the task's repositories at a fresh snapshot, as a plan would) and "From a real step run…" for the brief (a stored context bundle). Variables shows each variable's type, meaning and its value in a chosen sample (`render` returns the view).
- Save needs a note and never activates. A "Use revision N" button follows the save, and History has *Use this*, *Switch back*, *Name as variant*, *Edit from here* and *Export as default*, plus the plans and runs that used each revision and the audit trail.
- Export as seed (§7 Q1): `POST /api/prompts/:id/export` writes the revision to `registries/prompts/<id>.md`, keeps the front matter and its comments, sets the params and raises the seed version one minor step. It needs a person with the approver role. `DEVSTUDIO_PROMPT_EXPORT_DIR` writes elsewhere. The golden snapshots then need updating in the same pull request, and once the new seed is merged the revision in use shows as stale.
- Not built: per-harness brief variants (§7 Q2, not needed in this version).

**Phase 5: trials, comparison and variants.**
The trial endpoint and panel, side-by-side comparison, variant selectors on plan and dispatch, `live-check --prompt-variant`, and the optional retry note.
*Done when:* a trial with the fixture proposer shows the validation outcome without creating a plan; one initiative re-planned with two variants shows both plan revisions with their prompt refs.
*Status:* done; `tests/prompt-trials.test.ts` covers the checks. How it was built:
- `POST /api/prompts/planning.decompose/trial` takes a task and a draft, a revision or a variant (and optionally the agent). `ModelSupervisor.trial` runs the same proposer, sandbox, timeout and `validateProposal` as a real plan and returns the rendered prompt, the raw reply, the outcome (`ok`, or `failure`: rejected, model or not-split, with the reason) and the packages and layers. No plan is made and the task does not change; a `prompt.trial.ran` event records each trial. A draft must pass the save-time checks first, so a trial never sends a prompt without the output contract. Trials need the operator role, like planning.
- *Try it* and *Compare* tabs on the planning prompt (`PromptTrial.tsx`). Both warn that a trial uses model tokens and can take up to the planner timeout (from `GET /api/prompts/planning.decompose`). Compare runs A and B one to five times each, one after another, and shows the runs side by side: accepted count, step and layer counts, step titles and paths, whether the step count held steady, and how much of the paths the first accepted plans share.
- Variants on real work (`PromptVariants.tsx`): a "Planning prompt" choice in the start form's advanced options when "Break into steps" is on, and "Plan again" with a variant under the plan's Technical details, next to a table of every plan revision with its planning prompt, step count and layers. The plan records `promptVariant` with its `promptRefs`. A "Brief wording" choice in Run settings is sent with each dispatch (`briefVariant`), resolved to a revision, recorded in `dispatchOptions` and in the evidence (`brief.variant`); a retry or resume keeps the attempt's revisions. Choices appear only once a variant is named.
- `npm run live-check -- --harness <h> --prompt-variant <name> [--prompts-from <dataDir>]` copies the Studio's prompt overlay into its throwaway data directory and plans (and with `--run`, dispatches) with that variant, checking that the plan and the run recorded it.
- The retry note (§4.6) was built in phase 2.

## 6. Risks and decisions

| Topic | Decision / mitigation |
|---|---|
| An edit breaks reply parsing or drops a safety rule | Locked partials plus save-time validation (§3.2, §3.6). Output parsing stays in code |
| An override hides later improvements to the defaults | The *Stale* badge when the seed version moves past the revision's base |
| Brief wording changes after a plan is approved | Allowed and recorded on the execution. Locked fragments carry the safety content. Revisit if governance wants approval to cover the brief |
| Remote runners on an older build | The rendered brief ships in the job (phase 2), so runners never render it |
| Prompt text reaching a model provider | No change: prompts already go to the harness the person chose. Templates hold no secrets, and the render API never returns credentials |
| Trial cost | Trials are explicit clicks with a token warning and the existing planner timeout. There is no automatic batch evaluation |
| Mustache dependency | One small package with no dependencies. The alternative is a hand-written section renderer of about 80 lines. Prefer the library unless the dependency policy says no |

## 7. Open questions

1. Should prompt edits be per installation only (the overlay in the data directory), or also exportable as a bundle so a tuned set can be shared between machines or promoted back into the git seeds? Decided: **Export as seed** (it writes `registries/prompts/*.md` for a PR), built in phase 4.
2. Per-harness variants of the brief (for example shorter wording for Pi)? The resolution order in §3.4 can take a `harness` key later. Decided: not in this version.
3. Should the complexity/model-tier feature (remediation plan §4) store its planner instructions in `planning.decompose`? Yes. It should land after phase 1, so its new instructions arrive as a template edit rather than more string concatenation.
