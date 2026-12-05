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
- Run the rollback check against a throwaway repository you own: publish a branch and draft PR, force a later failure, confirm the draft closes and the branch is removed or restored.
- Done when: it passes against real GitHub, and the check is kept as a script beside `live-check`.

## 4. Complexity rating and model tier (new feature)
Today nothing rates a work package's difficulty, and no adapter passes `--model` or an effort setting, so every run uses the CLI default.
1. The planner returns a `complexity` (low, medium, high) per package with a one-line reason.
2. Add `model` / `effort` to `spec.execution`, with a per-harness tier table in settings.
3. Adapters pass it (`--model` for Claude; the Pi and Codex equivalents).
4. A failed verification retries once one tier up before switching harness.
5. The plan view shows the tier and lets you change it before approval.
- Done when: the tier shows on the plan, is passed to a real run (visible in the run's session line), and a forced failure escalates one tier. Tests cover each step with the fixture harness.

## 5. Review leftovers from PR #1
- An engine auto-retry after a failed fixture dispatch can switch harness and inherit the task's recorded network consent. Decide: require fresh consent on a harness switch.
- Settings shows a second page heading under its tabs.
- Timeline still shows raw event types.
- Agent-certify server errors still mention a spec section number.
- Scanner and RKP views were checked only with mocked responses.
- Done when: each is fixed or recorded as accepted.

## 6. Known limits (accept or schedule)
- Shared workspaces run on the local runner only.
- Publishing is npm-protocol only, root `package.json`, no repository scripts; un-publish depends on the registry.
- Previews, audits and service checks run one repository at a time and cannot be one step across repositories.
- Read-only native tests need `bubblewrap`.
- Done when: you have said which of these matter enough to build.

## Order
1 → 2 → 3 can run in parallel with 5; do 4 after 2, so the tier choices can be judged on real runs.
