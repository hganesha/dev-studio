import { checkedGit, git, run } from "../common/fsutil.ts";
import type { PullRequestRouting } from "../contracts/index.ts";

/** Where a pull request goes. The routing fields say whether a GitHub App binding, a personal GitHub CLI account or the legacy token carries it. */
export interface PullRequestTarget extends PullRequestRouting { owner: string; repository: string; base: string }
/** `created` is false when an open draft for the branch already existed (for example from an earlier delivery). */
export interface PublishedPullRequest { number: number; url: string; created?: boolean; nodeId?: string }
export interface PullRequestRollback { target: PullRequestTarget; branch: string; head: string; number?: number;
  /** Branch head before this publication; absent when the branch did not exist. */ previous?: string; created?: boolean }
export interface PullRequestPublisher {
  /** `context.studioWorkspaceId` is the workspace of the task being delivered (a GitHub App binding must belong to it). */
  target(repositoryPath: string, context?: { studioWorkspaceId?: string }): Promise<PullRequestTarget>;
  /**
   * Put the delivery branch on the remote without opening a pull request. Pushing a branch notifies nobody; opening a pull
   * request does. A group delivery pushes every repository first and opens the pull requests only once all of them are there.
   * Optional: without it, `publish` does both at once.
   */
  push?(request: { checkout: string; target: PullRequestTarget; branch: string; head: string; expected?: string }): Promise<void>;
  publish(request: { checkout: string; target: PullRequestTarget; branch: string; head: string; expected?: string; title: string }): Promise<PublishedPullRequest>;
  /**
   * Undo a publication: close the draft pull request and delete its branch, or put the branch back to `previous`.
   * Must leave the branch alone when it no longer points at `head`. Optional: a publisher without it cannot undo.
   */
  rollback?(request: PullRequestRollback): Promise<void>;
}

/** Studio delivery branches: the only refs a publisher pushes, restores or deletes. */
export const DELIVERY_BRANCH = /^devstudio\/delivery\/init-[a-z0-9]+$/;

/** Owner and name from a github.com origin URL (lower-cased), or a plain error. */
export function repositoryCoordinates(remote: string) {
  const path = remote.match(/^(?:https:\/\/github\.com\/|git@github\.com:)([a-zA-Z0-9-]+)\/([a-zA-Z0-9_.-]+)\/?$/i);
  const repository = path?.[2].replace(/\.git$/i, "");
  if (!path || !repository || [".", ".."].includes(repository)) throw new Error("pull-request delivery requires a github.com origin");
  return { owner: path[1].toLowerCase(), repository: repository.toLowerCase() };
}

type GitRunner = typeof run;
type Fetcher = typeof fetch;
export const SAFE_GIT_ENV = ["PATH", "LANG", "LC_ALL", "TZ", "SSL_CERT_FILE", "SSL_CERT_DIR"];

const gitAuthorization = (token: string) => `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;

export class GitHubPublisher implements PullRequestPublisher {
  constructor(private token: () => string | undefined, private fetcher: Fetcher = fetch, private gitRunner: GitRunner = run,
    private beforeWrite?: () => Promise<string>) {}

  private credential() {
    const token = this.token();
    if (!token || !/^[a-zA-Z0-9_-]{20,256}$/.test(token)) throw new Error("set DEVSTUDIO_GITHUB_TOKEN to configure pull-request delivery");
    return token;
  }

  async target(repositoryPath: string): Promise<PullRequestTarget> {
    const remote = await git(repositoryPath, "config", "--local", "--get", "remote.origin.url");
    if (remote.code) throw new Error("pull-request delivery requires an origin remote");
    const coordinates = repositoryCoordinates(remote.stdout.trim());
    const response = await this.api(coordinates, "", this.credential());
    if (!response.ok) throw new Error(`cannot read GitHub repository (HTTP ${response.status})`);
    const data = await response.json() as { default_branch?: string };
    if (typeof data.default_branch !== "string" || !data.default_branch ||
        (await git(repositoryPath, "check-ref-format", `refs/heads/${data.default_branch}`)).code) {
      throw new Error("GitHub repository returned an invalid default branch");
    }
    return { ...coordinates, base: data.default_branch, via: "legacy-token" };
  }

  private async api(target: Pick<PullRequestTarget, "owner" | "repository">, path: string, token: string, body?: object, method = body ? "POST" : "GET") {
    if (method !== "GET" && this.beforeWrite) token = await this.beforeWrite();
    return this.fetcher(`https://api.github.com/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repository)}${path}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: {
        accept: "application/vnd.github+json", authorization: `Bearer ${token}`,
        "x-github-api-version": "2026-03-10", ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  async push({ checkout, target, branch, head, expected }: Parameters<NonNullable<PullRequestPublisher["push"]>>[0]) {
    if (target.base === branch || !/^devstudio\/delivery\/init-[a-z0-9]+$/.test(branch)) {
      throw new Error("pull requests must use a Dev Studio delivery branch");
    }
    const token = this.credential();
    const remote = `https://github.com/${target.owner}/${target.repository}.git`;
    const ref = `refs/heads/${branch}`;
    const env: NodeJS.ProcessEnv = Object.fromEntries(SAFE_GIT_ENV.flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https",
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
      GIT_CONFIG_VALUE_0: gitAuthorization(token),
      GIT_CONFIG_KEY_1: "http.followRedirects", GIT_CONFIG_VALUE_1: "false",
      GIT_CONFIG_KEY_2: "core.hooksPath", GIT_CONFIG_VALUE_2: "/dev/null",
    });
    const transport = (args: string[]) => this.gitRunner("git", args, { cwd: checkout, env, timeoutMs: 120_000 });
    const remoteHead = await transport(["ls-remote", "--exit-code", remote, ref]);
    if (remoteHead.code !== 0 && remoteHead.code !== 2) throw new Error("could not read GitHub delivery branch");
    if (remoteHead.stdout.trim().split("\t")[0] !== head) {
      if (expected) await checkedGit(checkout, "merge-base", "--is-ancestor", expected, head);
      if (this.beforeWrite) env.GIT_CONFIG_VALUE_0 = gitAuthorization(await this.beforeWrite());
      const push = await transport(["push", "--quiet", `--force-with-lease=${ref}:${expected ?? ""}`, remote, `${head}:${ref}`]);
      if (push.code) throw new Error("GitHub branch publication failed or delivery head changed");
    }
  }

  async publish({ checkout, target, branch, head, expected, title }: Parameters<PullRequestPublisher["publish"]>[0]) {
    await this.push({ checkout, target, branch, head, expected });
    const token = this.credential();
    const query = new URLSearchParams({ state: "open", head: `${target.owner}:${branch}`, base: target.base });
    const existing = async () => {
      const response = await this.api(target, `/pulls?${query}`, token);
      if (!response.ok) throw new Error(`could not list existing pull requests (HTTP ${response.status})`);
      return (await response.json() as { number?: number }[])[0];
    };
    let pull = await existing();
    let created = false;
    if (!pull) {
      const response = await this.api(target, "/pulls", token, {
        title: title.slice(0, 200), head: branch, base: target.base, draft: true,
        body: `Dev Studio validated commit \`${head}\`. Review the diff and run your repository checks before merging.`,
      });
      if (response.status === 422) pull = await existing(); // another request may have created it
      else if (!response.ok) throw new Error(`could not create draft pull request (HTTP ${response.status})`);
      else { pull = await response.json() as { number?: number }; created = true; }
    }
    if (!pull?.number || !Number.isSafeInteger(pull.number) || pull.number < 1) throw new Error("GitHub returned no valid pull request");
    return { number: pull.number, url: `https://github.com/${target.owner}/${target.repository}/pull/${pull.number}`, created };
  }

  async rollback({ target, branch, head, number, previous, created }: PullRequestRollback) {
    if (target.base === branch || !/^devstudio\/delivery\/init-[a-z0-9]+$/.test(branch)) throw new Error("pull requests must use a Dev Studio delivery branch");
    const token = this.credential();
    const refPath = `/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`;
    const current = await this.api(target, refPath, token);
    let sha: string | undefined;
    if (current.status !== 404) {
      if (!current.ok) throw new Error(`could not read the delivery branch (HTTP ${current.status})`);
      sha = (await current.json() as { object?: { sha?: string } }).object?.sha;
    }
    if (sha === undefined && previous) throw new Error("the delivery branch is gone; it was not restored");
    if (sha !== undefined && sha !== head && sha !== previous) throw new Error("the delivery branch changed after publication, so it was left alone");
    // a crash can lose the note of whether we opened the request; our request names the head it was opened for, an older one does not
    if (number && previous && created === undefined) {
      const found = await this.api(target, `/pulls/${number}`, token);
      if (found.ok) created = ((await found.json() as { body?: string }).body ?? "").includes(`\`${head}\``);
    }
    // close the draft first so a half-undone delivery never leaves an open request pointing at a deleted branch
    if (number && (!previous || created)) {
      const closed = await this.api(target, `/pulls/${number}`, token, { state: "closed" }, "PATCH");
      if (!closed.ok) throw new Error(`could not close draft pull request #${number} (HTTP ${closed.status})`);
    }
    if (sha === undefined || sha === previous) return; // the branch never moved, or is already back
    const moved = previous
      ? await this.api(target, refPath, token, { sha: previous, force: true }, "PATCH")
      : await this.api(target, refPath, token, undefined, "DELETE");
    if (!moved.ok && moved.status !== 404 && moved.status !== 422) throw new Error(`could not ${previous ? "restore" : "delete"} the delivery branch (HTTP ${moved.status})`);
  }
}
