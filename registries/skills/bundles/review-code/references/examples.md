# findings@1 examples

## Clean review

Nothing met the bar. The report still names every file that was read and judged.

```json
{ "reviewedPaths": ["src/auth/session.ts", "src/auth/session.test.ts"], "findings": [] }
```

## Reports the verifier rejects

| Report | Why it fails |
| --- | --- |
| `"findings": []` with no `reviewedPaths` | `reviewedPaths` must list at least one file |
| `"reviewedPaths": ["src/"]` | a directory, not a regular file |
| `"reviewedPaths": ["./src/a.ts"]` or `["src/../a.ts"]` | not a plain repository-relative path |
| a path created during the review, or under `.claude/skills/` | not a file in the approved snapshot |
| a finding whose `path` is not in `reviewedPaths` | every cited file must be a reviewed file |
| `"line": 0`, or the line number from a diff hunk header | lines are one-based positions in the file itself |
| `"evidence": "return a - b"` when line 3 reads `return a + b;` | evidence must be copied from the cited line |
| `"evidence": "if (x) {\n  run();"` | evidence must come from a single line |
| `"severity": "major"` | severity is critical, high, medium or low |
| any repository file changed, even a whitespace fix | a review must leave the source unchanged |
