# Workchunk B: scope, skills, GitHub App and Studio surfaces

Wave 1 · Branch `claude/wave1-scope-skills` from `main` after PR #18 merges · Overview and merge protocol: [workchunks.md](workchunks.md)

Fix the Calm UI baseline. Add the Studio workspace and project scope that later settings hang from. Lock and stage portable skills on today's transports with honest evidence. Ship two pilot skill bundles. Connect GitHub through an App, binding repositories to a workspace and publishing draft PRs with short-lived installation credentials. Chunk A builds the harness integration layer at the same time, so this chunk leaves existing adapter files alone.

Read first: [calm-ui-alignment-plan.md](calm-ui-alignment-plan.md) (the screen table, “Scope, persistence, and access”, Slice 1), [skill-acp-alignment-plan.md](skill-acp-alignment-plan.md) §2 and §5 Stage A, [harness-skills-catalog.md](harness-skills-catalog.md) §§1, 2, 6 and 7, and [github-integration-plan.md](github-integration-plan.md) §§3, 4.1 and 7 Phases 1–2.

## Ownership

| You own | You may touch lightly | Do not touch |
| --- | --- | --- |
| `apps/studio-web/` (except the two lines chunk A changes in `Cockpit.tsx` and `Governance.tsx`), `apps/control-plane/`, `packages/persistence/`, `packages/planning-engine/`, `packages/integration-engine/github.ts`, `packages/workspace-manager/`, `registries/skills/`. New: `packages/skills/`, `packages/github-app/`. | `packages/contracts/index.ts` (only the fields listed in [workchunks.md §3](workchunks.md#3-contract-agreed-before-both-chunks-start)). `packages/workflow-runtime/engine.ts`, with hunks marked `// wave1-B`. New files under `adapters/` if a skill needs a per-harness discovery table. | Existing files in `adapters/*`, `packages/runner-transport/`, `apps/runner-daemon/`, `registries/components/03-harnesses.yaml`. Chunk A owns these. Type integration IDs as `string` with `// TODO(wave1-merge)`. |

## Tracks

B1, B2, B3 and B5 can start together. B4 waits on B3's contracts. B5 stores bindings against B2's workspace record, using the constant `DEFAULT_STUDIO_WORKSPACE_ID = "default"` until B2 lands.

### B1. Calm baseline fixes (Calm UI Slice 1, screen table)

1. **Work.** When there are zero repositories, the footer names the next step (“Add a repository to run”) and offers GitHub import once B5 has a connection. Attention items link to the exact plan revision, step, attempt or interaction.
2. **Plan.** The step drawer gets `role="dialog"`, an accessible name, initial focus and focus return. The drawer shows the source, model tier, intended harness and, once B3 lands, the skill locks.
3. **Run.** Separate the event-stream connection from execution state. A finished attempt shows its outcome, and connection shows as a small secondary indicator. Group retries under their step.
4. **Review.** Rename the secrets check to match what it does, for example “No known secret patterns found” (`ui.tsx:183`). Add one disclosure for execution inputs and provenance with explicit “Not recorded” gaps.
5. **Deliver.** Use one delivery read model, so a group never shows “Delivered” beside a batch that is still “Combining”.
6. **Environments and Runners.** Count only live, eligible registrations as ready (`Runners.tsx:38`). Keep declared members in the sizing disclosure. A preview for a declared cloud target says “Preview only”, not “Ready”.

**Done when:** `tests/ui-flow.test.ts` covers each fix. The browser suites pass in both themes at 1024, 1280 and 1440 pixels, with keyboard navigation and focus return for the drawer.

### B2. Studio workspace, projects and effective settings (Calm UI Slice 1)

1. Add `StudioWorkspace` and `Project` records. A project is a named, ordered set of repositories with defaults. Migrate existing data into one `default` workspace and one `default` project. Add `projectId` to initiatives. Keep the name `studioWorkspaceId`, because `ExecutionAttempt.workspaceId` already means the execution checkout.
2. In Work, show a compact project selector when more than one project exists, with **All projects** for the task list and inbox.
3. Resolve settings in the order **explicit task choice → repository → project → workspace → installation → seed**. Start with prompt variant defaults, model tiers, RKP defaults and decomposition. Add `GET /api/effective-settings?initiativeId|projectId`, which returns each value with its source, revision and any policy lock. Guard writes with revision IDs and reject stale writes with a reload-and-compare response. The UI shows **Inherited**, **Overridden** and **Policy locked**.
4. Extend the role gate with workspace and project checks on reads: list filters, direct navigation, artifacts, usage lookups and event streams.
5. Regroup Settings into **Projects and repositories**, **Prompts**, **Agents** (move Model tiers here with the harness matrix), **Environments**, **Registry and scanners**, **Connections** (filled by B5) and **Governance**. Redirect old `#settings/<tab>` links.

**Done when:** after a refresh or restart, one project's choices still apply and another project's defaults stay isolated. A viewer cannot operate, and another workspace cannot read an artifact or stream by ID. Old records load with **Not recorded** provenance. New tests: `tests/scope-settings.test.ts`, plus additions to `tests/control-plane-access.test.ts`.

### B3. Skill bundles, bindings, locks, staging and evidence (alignment Stage A)

1. **Contracts.** Add `SkillBundle` (`origin: bundled | upstream-package | studio-authored`, source revision, license, `bundleDigest`, file list) and `SkillBinding` (`harness`, `integrationId: string`, `kind: skill-file | native-workflow | task-brief`, native name, staged path, invocation method, required tools). Extend each `skillLock` entry with an optional `bundleDigest` and `bindingPolicy: "native-required" | "brief-fallback-allowed"`. Plans approved before this change keep their digests and run the text procedure unchanged.
2. **`packages/skills`.** Load bundles from `registries/skills/bundles/<id>/SKILL.md` plus declared references. Compute digests. Validate frontmatter (`name` matches the directory and `description` is present). Flag `allowed-tools`, hooks, model overrides and forks as proposed behaviour that must fit policy. Reject symlinks and scripts that were not approved.
3. **Resolve before launch.** Intersect the approved bindings with the harness, the integration string and the runner. Record why each candidate was chosen, unavailable or downgraded. A `native-required` skill with no eligible binding blocks before launch with a reason. An allowed fallback runs through the task brief and says so.
4. **Stage a known copy.** Materialize the bundle from its digest into the harness discovery path inside the checkout: `.claude/skills/<name>/` for `claude.cli`, and `.agents/skills/<name>/` for Codex. Every other integration uses the task brief. Exclude staged paths from scope checks, patches and delivery commits in `packages/workspace-manager`. Make them read-only where the runtime allows it.
5. **Evidence.** Add `ExecutionAttempt.skillEvidence[]`, with four separate facts per skill: `staged` (digest and path), `advertised` (if observable), `invocation` (requested or observed, plus what proves it) and `verified` (verifier outcome). For `claude.cli`, mark a skill observed only when a normalized tool event shows it loading the staged path. Otherwise record “not observable on this integration”.
6. **UI.** Add a Registry → Skills tab to browse and filter skills, with details showing requirements, acceptance, source, version, license, digest and bindings. The Plan drawer lists locked skills and their binding policy, and lets an approver change the policy before approval. Run and Review show the resolved binding, the fallback reason, the invocation evidence and the verifier result.

**Done when:** a fixture run stages a bundle, keeps it out of the diff and records all four facts. A `native-required` skill on an ineligible harness blocks before launch. An allowed fallback is labelled in Run and Review. Old plans render exactly as before (`tests/prompt-golden.test.ts` unchanged). New tests: `tests/skills-lock.test.ts` and `tests/skills-staging.test.ts`.

### B4. Two pilot bundles (catalog §6)

1. **`review.code`.** A Studio-authored read-only review procedure that produces `findings@1`: `reviewedPaths`, plus findings with `path`, one-based `line`, `severity`, `summary` and exact `evidence`, and an empty array for a clean report. Add a skill-file binding for `claude.cli` and a task-brief binding for the other harnesses. Leave Codex `review/start` for wave 2, because it needs App Server changes in chunk A's files.
2. **`ui.design`.** A Studio-authored portable design procedure. Do not copy an upstream skill's text. Its acceptance asks for screenshots of the primary flow and the requested states, using `checks.preview` where it applies.

**Done when:** both bundles load, lock, stage and verify on the fixture. The existing report verifier accepts the review output, including an empty report and zero source edits. A live Claude run is listed as a check for the operator to run.

### B5. GitHub App connection and App-backed draft PRs (GitHub plan Phases 1–2)

1. **Connection.** Add a GitHub App record (App ID, slug, host) with the private key and webhook secret in PR #18's encrypted secret store. Add `github-app-private-key` and `github-webhook-secret` to `SECRET_NAMES`. Verify installations, compare granted against required permissions, and record suspension and removal.
2. **Credential broker** (`packages/github-app`). Mint installation tokens on demand, scoped to the operation, the repository IDs and the permissions it needs. Cache them by scope until shortly before expiry. Tokens stay in the controller: never pass them to a harness, a brief, an event, a log or a patch. Accept long token formats.
3. **Repository binding.** Import selected repositories from an installation into a Studio workspace. A task pins source to a commit. Deny access to a repository that is outside the installation or not bound in Studio, even if the origin URL or request body names it.
4. **App-backed draft delivery.** For bound repositories, publish the validated head and create or reuse a draft PR through the existing publisher interface, using App credentials. Journal each external write with an idempotency key before it runs. After a crash following the push or the PR creation, a retry recovers the same outcome. A branch that moved blocks retry and rollback with a visible reason. Keep `DEVSTUDIO_GITHUB_TOKEN` delivery, labelled “Legacy token delivery” in the UI.
5. **UI.** Settings → Connections manages the App registration, shows installation health and permissions, and offers refresh and revoke. Repository detail shows binding status. Work offers GitHub import beside local folders. Deliver shows one row per repository with destination, validated SHA and PR link.

**Done when:** everything runs against fixture HTTP and Git transports, with no live GitHub. Tests cover: a connected App imports a repository and pins source, access to an unbound repository is denied, token rotation, repository removal, crash after push, crash after PR creation, a moved ref, and redaction. Extend `tests/github-publication.test.ts` and `tests/github-rollback.test.ts` and add `tests/github-app.test.ts`. The live pilot, with PATs disabled on a private test repository, is a check for the operator to run.

## Out of scope for this chunk

Webhook inbox, CI observation, cross-harness repair and merge (GitHub Phases 3–5). Codex `skills/list` and `review/start` bindings. ACP and MCP. Execution profiles and model connections. Edits to existing adapter files.

## Handoff

Open a draft PR early and keep `npm run typecheck`, `npm test`, `npm run conformance` and the browser suites green. List each `TODO(wave1-merge)` in the PR description, along with how legacy records behave. End with a table of the acceptance items above and the test that proves each one.
