import { git, run } from "../common/fsutil.ts";
import type { PersonalGitHubBinding } from "../contracts/index.ts";
import { GitHubPublisher, repositoryCoordinates, type PullRequestPublisher, type PullRequestTarget } from "./github.ts";

const host = "github.com";
const loginPattern = /^[a-z\d](?:[a-z\d-]{0,38})$/i;
const idOf = (value: number) => Number.isSafeInteger(value) && value > 0;
type AccountSelection = () => string | undefined;

/** Executes in the controller's OS account (the selected distro on Windows). */
export class PersonalGitHub {
  constructor(private cli = run, private api = fetch) {}

  private async gh(args: string[]) {
    const env: NodeJS.ProcessEnv = { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
    for (const key of ["PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "XDG_CONFIG_HOME", "GH_CONFIG_DIR", "LANG"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const result = await this.cli("gh", args, { env, timeoutMs: 15_000 });
    if (result.code) throw new Error("GitHub CLI sign-in is unavailable. Reconnect the selected account in the controller's environment.");
    return result.stdout.trim();
  }

  async confirm(account: string) {
    if (typeof account !== "string" || !loginPattern.test(account)) throw new Error("Enter a GitHub.com account login.");
    const active = await this.gh(["auth", "status", "--active", "--hostname", host, "--json", "hosts", "--jq",
      '.hosts["github.com"][] | select(.active and .state == "success") | .login']);
    if (active.toLowerCase() !== account.toLowerCase()) throw new Error("The active GitHub CLI account differs from the selected account. Switch back or choose the intended account.");
    return active.toLowerCase();
  }

  async resolve(account: string, coordinates: { owner: string; repository: string }) {
    const login = await this.confirm(account);
    // --user fixes the account even if another process changes the active gh account after the status probe.
    const token = await this.gh(["auth", "token", "--hostname", host, "--user", login]);
    if (!token || /\s/.test(token)) throw new Error("Reconnect the selected GitHub CLI account.");
    const get = async (path: string) => {
      const response = await this.api("https://api.github.com" + path, {
        headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(15_000), redirect: "error",
      });
      if (!response.ok) throw new Error(`Personal GitHub access refused (HTTP ${response.status}). Check the selected account and repository permissions.`);
      return response.json();
    };
    const name = coordinates.owner + "/" + coordinates.repository;
    const user = await get("/user");
    if (user.login?.toLowerCase() !== login || !idOf(user.id)) throw new Error("GitHub could not confirm the selected account.");
    const repo = await get("/repos/" + encodeURIComponent(coordinates.owner) + "/" + encodeURIComponent(coordinates.repository));
    if (!idOf(repo.id) || repo.full_name?.toLowerCase() !== name.toLowerCase() || repo.permissions?.push !== true) {
      throw new Error("GitHub could not confirm write access to the selected repository.");
    }
    const binding: PersonalGitHubBinding = { host, account: login, accountId: user.id, repositoryId: repo.id };
    return { binding, token };
  }
}

/** Route every operation by its durable target, including retries and compensation. */
export class DesktopGitHubPublisher implements PullRequestPublisher {
  constructor(private selected: AccountSelection, private personal = new PersonalGitHub(),
    private legacy: PullRequestPublisher = new GitHubPublisher(() => process.env.DEVSTUDIO_GITHUB_TOKEN),
    private withToken: (get: () => string, beforeWrite?: () => Promise<void>) => PullRequestPublisher =
      (get, beforeWrite) => new GitHubPublisher(get, fetch, run, beforeWrite)) {}

  async target(path: string): Promise<PullRequestTarget> {
    const account = this.selected();
    if (!account) return this.legacy.target(path);
    const origin = await git(path, "config", "--local", "--get", "remote.origin.url");
    if (origin.code) throw new Error("Personal GitHub delivery requires an origin remote.");
    const coordinates = repositoryCoordinates(origin.stdout.trim());
    const { binding, token } = await this.personal.resolve(account, coordinates);
    const target = await this.withToken(() => token).target(path);
    if (target.owner !== coordinates.owner || target.repository !== coordinates.repository) throw new Error("Repository origin changed during validation.");
    return { ...target, personalGitHub: binding };
  }

  private async publisher(target: PullRequestTarget) {
    const pinned = target.personalGitHub;
    const account = this.selected();
    if (!pinned && !account) return this.legacy;
    const resolveCredential = async () => {
      const selected = this.selected();
      if (!pinned || !selected || selected.toLowerCase() !== pinned.account) throw new Error("Delivery credential selection changed. Restore the originally selected GitHub identity before retrying.");
      const { binding, token } = await this.personal.resolve(selected, target);
      if (pinned.host !== binding.host || pinned.accountId !== binding.accountId || pinned.repositoryId !== binding.repositoryId) {
        throw new Error("The GitHub identity or repository changed since delivery validation.");
      }
      return token;
    };
    let token = await resolveCredential();
    return this.withToken(() => token, async () => { token = await resolveCredential(); });
  }

  async push(req: Parameters<NonNullable<PullRequestPublisher["push"]>>[0]) {
    const publisher = await this.publisher(req.target);
    if (!publisher.push) throw new Error("Selected GitHub publisher cannot stage a branch.");
    return publisher.push(req);
  }
  async publish(req: Parameters<PullRequestPublisher["publish"]>[0]) { return (await this.publisher(req.target)).publish(req); }
  async rollback(req: Parameters<NonNullable<PullRequestPublisher["rollback"]>>[0]) {
    const publisher = await this.publisher(req.target);
    if (!publisher.rollback) throw new Error("Selected GitHub publisher cannot undo a delivery.");
    return publisher.rollback(req);
  }
}
