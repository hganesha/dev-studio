/**
 * Check of the pull-request rollback against REAL GitHub (item 3 of docs/remediation-plan.md).
 *
 *   DEVSTUDIO_GITHUB_TOKEN=… npm run github-rollback-check -- --repo you/throwaway          # shows the plan, changes nothing
 *   DEVSTUDIO_GITHUB_TOKEN=… npm run github-rollback-check -- --repo you/throwaway --yes    # runs it
 *
 * Use a throwaway repository you own, with at least one commit on its default branch. The token needs Contents and
 * Pull requests write access to that repository (a fine-grained token limited to it is best). The token is read from
 * DEVSTUDIO_GITHUB_TOKEN, the same variable the app uses, and is never printed.
 *
 * Uses the real GitHubPublisher (push, publish, rollback) in three scenarios, each reported as PASS/FAIL:
 *   1. a new branch and draft pull request, rolled back: the draft is closed and the branch deleted;
 *   2. an existing branch moved forward and a draft opened, rolled back: the branch is back at its previous head;
 *   3. a branch someone else pushed to after publication: the rollback refuses and leaves it alone.
 * Everything it creates is removed afterwards, also when a scenario fails or you press Ctrl-C. Exit code 0 means every
 * check passed; 1 means a check failed or cleanup left something behind; 2 means it did not start.
 * The scenario logic is in github-rollback-scenarios.ts and is covered by tests/github-rollback-check.test.ts.
 */
import { parseArgs } from "node:util";
import { tmpdir } from "node:os";
import { ROOT, git } from "../packages/common/fsutil.ts";
import { checkRepositoryArgument, createRollbackCheck, describePlan, newRunId, preflight, redact } from "./github-rollback-scenarios.ts";

const usage = "usage: npm run github-rollback-check -- --repo owner/name [--yes]";
const { values } = parseArgs({ options: { repo: { type: "string" }, yes: { type: "boolean", default: false }, help: { type: "boolean", default: false } } });
if (values.help) { console.log(usage); process.exit(0); }

const projectRemotes = (await git(ROOT, "remote", "-v")).stdout.split("\n").map(line => line.split(/\s+/)[1]).filter(Boolean);
const coordinates = checkRepositoryArgument(values.repo, projectRemotes);
if (typeof coordinates === "string") { console.error(`${coordinates}\n${usage}`); process.exit(2); }

const runId = newRunId();
console.log(describePlan(coordinates, runId, tmpdir()).join("\n"));

const token = process.env.DEVSTUDIO_GITHUB_TOKEN?.trim() ?? "";
if (!/^[a-zA-Z0-9_-]{20,256}$/.test(token)) {
  console.error("\nSet DEVSTUDIO_GITHUB_TOKEN to a GitHub token with Contents and Pull requests write access to that repository");
  console.error("(for example DEVSTUDIO_GITHUB_TOKEN=$(gh auth token) if the GitHub CLI is signed in).");
  process.exit(2);
}

try {
  const found = await preflight({ ...coordinates, token });
  console.log(`\nRead from GitHub (nothing changed): ${found.notes.join("; ")}`);
} catch (error) {
  console.error(`\nNot starting: ${redact(error instanceof Error ? error.message : String(error), token)}`);
  process.exit(2);
}

if (!values.yes) {
  console.log("\nDry run: nothing was changed on GitHub. Run the same command with --yes to do the above.");
  process.exit(0);
}

console.log("");
const check = createRollbackCheck({ ...coordinates, token, runId, log: line => console.log(line) });
let interrupted = false;
const stop = async () => {
  if (interrupted) return;
  interrupted = true;
  console.log("\nInterrupted: cleaning up before exit…");
  const problems = await check.cleanup();
  process.exit(problems.length ? 1 : 130);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

const results = await check.run();
const problems = await check.cleanup();
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? "; failed: " + failed.map(f => f.name).join("; ") : ""}`);
if (problems.length) console.log(`Cleanup left something behind; remove it by hand:\n  ${problems.join("\n  ")}`);
else console.log("Cleanup: nothing this run created is left open or on GitHub, apart from the closed drafts.");
process.exit(failed.length || problems.length ? 1 : 0);
