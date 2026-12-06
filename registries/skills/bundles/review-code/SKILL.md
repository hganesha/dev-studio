---
name: review-code
description: Read-only code review that returns a findings@1 report (reviewedPaths plus source-cited findings, or an explicit empty findings array). Use when a Dev Studio task brief asks for a code review, a diff review or a findings report, or names the review.code skill or the review workflow. Never edits source. Not for fixing the problems it finds, and not for audits against an approved control set.
---
# Review code (findings@1)

Review the approved source and report what is wrong with it in the form Dev Studio verifies. You are a reviewer on
this task, not an author: the deliverable is the report, and the repository must be byte-for-byte unchanged afterwards.

## Ground rules

- **Read only.** Do not create, edit, move, delete, format or stage repository files. Do not run anything that writes to
  the tree: formatters, code generators, installs, `git add`, `git commit`, `git stash`, `git checkout -- <path>`.
  The one file you may write is the report, and only when the brief asks for a file.
- **Stay in scope.** Review what the brief selects: its folder, the paths it names, or the approved base and head of a
  diff review. With no narrower scope, review the repository at the pinned snapshot.
- **Leave this skill alone.** Its directory is staged by Studio, read-only, and not part of the repository. Never list it
  as a reviewed path.
- **Report, don't fix.** Describe the fix direction in a finding's summary if it helps; do not apply it.

## Procedure

1. **Fix the scope.** Read the brief's objective and scope. For a diff review, list the changed files with
   `git diff --name-only <base> <head>` and read the hunks; otherwise list candidates with `git ls-files`.
   Only files committed in the reviewed snapshot can be cited.
2. **Read with context.** For each file in scope, read the whole file, then the callers, callees and tests its behaviour
   depends on. Any file you read and judged goes in `reviewedPaths`, including files where you found nothing.
3. **Hunt for defects that matter**, in this order:
   - correctness: wrong results, unhandled edge cases (empty, zero, negative, missing, duplicate), off-by-one, wrong
     operator or comparison, broken invariants, contracts that callers rely on;
   - security: injection, missing authentication or authorization, secrets in source, unsafe deserialization or path
     handling, trust in client input;
   - data and concurrency: lost writes, races, partial failure without rollback, resource leaks;
   - error handling: swallowed errors, misleading messages, failure paths that leave bad state;
   - tests: behaviour the change introduces with no test, or tests that cannot fail.
   Skip pure style preferences unless the repository's own instructions or linters require them.
4. **Prove each finding before you keep it.** Re-read the exact line. Check that nearby code, a caller or a test does not
   already handle the case. If you cannot point at one source line that shows the problem, drop the finding.
5. **Write the report** in the format below and deliver it exactly as the brief says (a file at
   `.devstudio/findings.json`, or JSON as your final reply).
6. **Confirm zero edits.** `git status --porcelain` must list no repository file you changed. If it does, restore it
   from the snapshot before you finish.

## Report format

```json
{
  "reviewedPaths": ["src/money.js", "test/money.test.js"],
  "findings": [
    { "path": "src/money.js", "line": 3, "severity": "high",
      "summary": "total() subtracts its second operand, so every order total is wrong; use a + b.",
      "evidence": "return a - b;" }
  ]
}
```

The verifier checks every one of these rules against the approved snapshot:

- `reviewedPaths`: at least one; distinct; repository-relative regular files committed in the snapshot. No leading `./`
  or `/`, no directories, no `..`, nothing under `.git/` or `.devstudio/`. When the brief selects a folder, every path
  starts with that folder.
- `path`: one of `reviewedPaths`.
- `line`: the one-based line number in that file at the snapshot, not a position in a diff hunk.
- `evidence`: text copied exactly from that single line (a substring with the same spacing and quotes). Keep it short
  and distinctive; never span lines, paraphrase or add ellipses.
- `severity`: `critical` (exploitable, data loss or outage), `high` (wrong behaviour on a normal path), `medium` (wrong
  on an edge case or a likely future defect), `low` (minor, with a concrete consequence).
- `summary`: one or two sentences saying what is wrong and what it causes.

**A clean review is a valid result.** If nothing meets the bar, submit `"findings": []` with the files you reviewed.
Never invent findings to fill the report. See `references/examples.md` for a clean report and common rejections.
