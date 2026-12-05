# Remediation plan after PR #1

PR #1 is merged. This is what is left, in the order to do it. Each item says what "done" means.

## 1. Housekeeping (you, 2 minutes)
- Delete the remote branches `claude/peaceful-johnson-bkdm2t` and `devstudio/delivery/init-rbcheckmxamkq5n`. The sandbox proxy cannot delete refs.
  `git push origin --delete claude/peaceful-johnson-bkdm2t devstudio/delivery/init-rbcheckmxamkq5n`
- Optional: turn on "Automatically delete head branches" in the repository settings.
- Done when: `main` is the only remote branch.

## 2. Live run on your machine (you run, I fix)
Run each harness you have, then send the output or let me run it in a session on your machine.
- `npm run live-check -- --harness claude --run`
- `npm run live-check -- --harness pi --run`
- `npm run live-check -- --harness codex --run` (if installed)
- Passed already: plan-only with Claude (7/7). Never run: `--run` on any harness, and anything with Pi or Codex.
- Fix what fails: planner output parsing for Pi/Codex, adapter flags, scope or check problems in the shared step.
- Done when: all three scenarios pass for Claude and Pi, and the failures that turn up are fixed with a test each.

## 3. Real GitHub rollback (needs a real token, on your machine)
- Only tested against an in-memory model; the sandbox proxy blocked the real ref changes.
- The check is `scripts/github-rollback-check.ts`. It uses the real `GitHubPublisher` in three scenarios: a new branch and draft rolled back (draft closed, branch deleted); an existing branch moved forward and rolled back (branch back at its previous head); a branch someone else pushed to after publication (rollback refuses and leaves it alone).
- You need a throwaway repository you own with at least one commit on its default branch (public, or private on a plan with draft pull requests), and a token with Contents and Pull requests write access to it.
- First run it without `--yes`: it prints exactly what it will do and changes nothing. Then run it with `--yes`:
  `DEVSTUDIO_GITHUB_TOKEN=$(gh auth token) npm run github-rollback-check -- --repo <you>/<throwaway>`
  `DEVSTUDIO_GITHUB_TOKEN=$(gh auth token) npm run github-rollback-check -- --repo <you>/<throwaway> --yes`
- It touches only its own three `devstudio/delivery/init-rbcheck…` branches, refuses this project's repository, and cleans up afterwards, also on failure or Ctrl-C. The closed drafts stay in the repository's closed list. Its logic is covered without network access by `tests/github-rollback-check.test.ts`.
- Done when: it passes against real GitHub (exit code 0, 9/9 checks).

## 4. Complexity rating and model tier (new feature) — **built; default tiers still to tune**
Today nothing rates a work package's difficulty, and no adapter passes `--model` or an effort setting, so every run uses the CLI default.
1. The planner returns a `complexity` (low, medium, high) per package with a one-line reason. **Done:** asked for in `registries/prompts/planning.decompose.md` and the output contract; checked by `checkComplexity` in `plan-validation.ts` (any letter case; missing means medium, "not rated"; anything else rejects the plan); carried onto `spec.complexity` by the model supervisor. The standard (heuristic) plan rates every package medium and says so.
2. Add `model` / `effort` to `spec.execution`, with a per-harness tier table in settings. **Done:** each attempt fills `spec.execution.model` / `effort` on its own copy of the package (the approved plan is untouched) from the tier table; a value pinned on the plan wins. The defaults are one table, `DEFAULT_MODEL_TIERS` in `packages/planning-engine/model-tiers.ts`; medium passes nothing, so it behaves as before. Settings → Model tiers edits it; the server stores only the changes (`settings.modelTiers` in the operational store, `GET`/`PUT /api/settings/model-tiers`, admin only).
3. Adapters pass it (`--model` for Claude; the Pi and Codex equivalents). **Done:** Claude `--model --effort`, Pi `--model --thinking` (both checked with `--help`), Codex `-c model=… -c model_reasoning_effort=…` for `exec` and the App Server (Codex is not installed here, so its flags were not checked against `--help`; the mock-provider App Server keeps its fixed model). OpenCode is not wired: it ignores the tier and the attempt records that (`modelTier.ignored`). The fixture harness takes `--model --effort` and prints them in its session line.
4. A failed verification retries once one tier up before switching harness. **Done:** in the engine's retry block (`retryDecision` in `model-tiers.ts`): an implementation failure retries once on the same harness one tier up, then switches harness as before. Each attempt records `modelTier` (tier, model, effort, escalated), and "Agent started" in the timeline shows it.
5. The plan view shows the tier and lets you change it before approval. **Done:** a chip on each step, and a "Model tier" section in the step drawer with the reason, what the planned agent runs it on, and low/medium/high buttons until approval (`POST /api/plans/:id/packages/:pkg/complexity`, approver role). The tier is part of the package, so the approved digest covers it.
- Done when: the tier shows on the plan, is passed to a real run (visible in the run's session line), and a forced failure escalates one tier. Tests cover each step with the fixture harness. **Covered by `tests/model-tier.test.ts`** with the fixture harness. **Open:** tune the default tiers from real Claude, Pi and Codex runs (after item 2).

## 5. Review leftovers from PR #1
- An engine auto-retry after a failed fixture dispatch can switch harness and inherit the task's recorded network consent. Decide: require fresh consent on a harness switch. **Fixed:** an automatic retry that switches harness drops a non-default network, so the attempt blocks with its normal remedy and a person confirms again; a retry on the same harness keeps it. Covered in `tests/model-tier.test.ts`.
- Settings shows a second page heading under its tabs. **Fixed:** a page inside Settings shows its description without its own heading (`EmbeddedPage` in `ui.tsx`).
- Timeline still shows raw event types. **Fixed:** the timeline and the event-ledger filter show a plain label for every event type the server records (`apps/studio-web/src/eventLabels.ts`), with a readable fallback for new ones; `tests/event-labels.test.ts` fails when a new event type has no label. Event details in the full timeline are still shown as recorded.
- Agent-certify server errors still mention a spec section number. **Fixed:** the error, two policy reasons, the generated Dockerfile and cloud-init headers, and a CLI help line are reworded without section numbers. Left as is: one runtime limitation line in `adapters/runtime-native` (owned by another change).
- Scanner and RKP views were checked only with mocked responses. **Fixed:** checked against the real engine on the python-app and customer-platform fixtures. The scanner list no longer shows only the scanners that ran while the full list is loading, and the server keeps the scanner list once loaded; engine values (kinds, evidence status, layout, coverage) read as plain words, and counts use the right plural. Covered by `tests/rkp-words.test.ts`; a browser test was not added because Playwright is not installed here.
- Done when: each is fixed or recorded as accepted.

## 6. Known limits (accept or schedule)
- ~~Shared workspaces run on the local runner only.~~ Fixed by 7.1.
- Publishing is npm-protocol only, root `package.json`, no repository scripts; un-publish depends on the registry.
- Previews, audits and service checks run one repository at a time and cannot be one step across repositories.
- Read-only native tests need `bubblewrap`.
- Done when: you have said which of these matter enough to build.

## 7. Environments (where work runs)
Today `native` (bubblewrap), `docker` and `remote` (the pull runner daemon) can run work. The rest is missing.
1. **Shared workspaces on remote runners.** **Done.** A shared workspace is one Git tree on the controller, so it ships to the runner through the same source bundle as any remote step, read-only members included. The agent and the step's checks run there, the result comes back as one patch, and the controller splits it into one change set per repository as for a local run. Scope checks still run on the controller, so a change to a read-only member is refused the same way. Tested in `tests/shared-remote.test.ts`: a two-repository step and a step that builds against mounted upstream code, both on a fixture runner and both delivered.
2. **Real agents through a remote runner.** The remote path has only run the fixture harness. Run Claude and Pi through it with `live-check`.
3. **Network consent without Docker.** Confirm the guided consent for `restricted` (plan item C2) is finished: a first-time local user should reach a running agent with one confirmation.
4. **Per-environment secrets.** **Done.** Settings → Environments names the places work runs: one runtime (`native`, `docker`, or `remote` for runner daemons), optionally narrowed to one runner pool. A step lands in the environment for its runtime and pool, else the one for its runtime alone, and the attempt records it (`placement`). An environment or a connected runner can hold a registry token (`registry-token`; `SECRET_NAMES` in `packages/persistence/secrets.ts` is where later kinds go).
   - Write-only: set, replace and remove through `PUT`/`DELETE /api/settings/{environments|runners}/:id/secrets/:name` (admin, and a signed-in person: a runner identity or a server without `DEVSTUDIO_AUTH_FILE` is refused). Views show only whether it is set, when and by whom. A response hook scrubs any stored value from every API response as a last line of defence.
   - Stored in `secrets.json` (0600) in the data directory, apart from `operational.json`, each value encrypted with AES-256-GCM under a key kept outside the data directory (`DEVSTUDIO_SECRETS_KEY_FILE`, default `~/.config/devstudio/secrets.key`, 0600, created on first use), bound to its slot. A copy of the data directory (backups, bug reports, agents working inside it) reveals no secret.
   - Resolution order for publishing: the environment's secret → the runner's secret → the server variable the plan names (`publish.tokenEnv`, default `DEVSTUDIO_NPM_TOKEN`), so existing setups work unchanged. The token is resolved when the package is checked, published and taken down; the delivery keeps only whose token it was (`package.credentialScope`), and the batch step says which source it used.
   - Remote runners: no shipped secret kind reaches a runner. Each kind declares its `reach`, and the default is `controller`, so a new kind stays on the controller unless it says otherwise; the registry token stays there, since a token that can publish must not reach code the agent wrote. A kind that opts in (`reach: "runner-checks"` with a `runnerEnv` variable) travels only with the step's own check: the verifier marks that command `purpose: "check"`, and only then does the `command` job carry `secrets`, filled with that runner's own environment and runner secrets when the command is sent. Provisioning, launch, probes and the agent's session get none. On the runner the value goes into that one process's environment (`-e NAME` for Docker) and is scrubbed from its output, and the controller scrubs it again. The server's own variables are never sent. `tests/env-secrets.test.ts` checks this end to end with a test-only kind and a real runner daemon.
   - Deleting an environment (`DELETE /api/settings/environments/:id`) or forgetting a runner daemon (`DELETE /api/runners/:id`) deletes its secrets.
   - Tested in `tests/env-secrets.test.ts`: the values appear in no API response, ledger event, artifact, context bundle, task brief, state or workspace file, also when the registry refuses the token and on refused API calls.
5. **Windows and macOS.** Native isolation is Linux bubblewrap only; other hosts need Docker. Decide whether to support them and with what sandbox.
6. **Cloud runtimes** (`vmss-docker`, `dedicated-vm`, `kubernetes`). These are placeholders that throw "no live runner daemon transport". The compiler already writes a Kubernetes `job.yaml` and a VM provisioning artifact, but nothing applies them. Build only the one you will use, and only with an account to test against.
7. **Runtime and model pairing.** **Done.** An environment (a runtime, optionally one pool) and a runner can carry model-tier defaults (Settings → Environments, same per-harness low/medium/high cells as Model tiers). Precedence, in `resolveTierAt` (`packages/planning-engine/model-tiers.ts`, reusing the tier table logic): a model or effort pinned on the package → the runner's defaults → the environment's defaults → the Settings tier table over the built-in defaults. A default applies only to the tiers it names. The tier is resolved again once the step has a runner, and `modelTier.source` / `sourceId` on the attempt record which one applied; the run view shows it ("from defaults of runner …"). Tested in `tests/runtime-tiers.test.ts` with the fixture harness, down to its session line.
- Done when: 1 passes a shared-workspace step on a remote runner with a test (done); 2 and 3 are verified by a real run; 4 to 7 are each built or recorded as not needed (4 and 7 built).

## Order
1 → 2 → 3 can run in parallel with 5; do 4 after 2, so the tier choices can be judged on real runs. In section 7, do 7.1 first; 7.6 only once you pick a cloud target.
