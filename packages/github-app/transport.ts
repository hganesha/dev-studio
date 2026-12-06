import { run, type ExecResult } from "../common/fsutil.ts";
import { SAFE_GIT_ENV } from "../integration-engine/github.ts";
import { scrubSecrets } from "../persistence/secrets.ts";

export type GitRunner = typeof run;

/** The canonical HTTPS endpoint of a bound repository. Never carries a credential. */
export const remoteUrl = (host: string, owner: string, name: string) => `https://${host}/${owner}/${name}.git`;

/**
 * The controller's own Git transport for one installation token. The credential goes in an environment-only HTTP header for
 * this host: never in the URL, the arguments, a config file or the checkout. System and global config, hooks, prompts and
 * redirects are off, only HTTPS is allowed, and anything Git prints is scrubbed of the token before it leaves.
 */
export function gitTransport(runner: GitRunner, host: string, token: string) {
  const header = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const env: NodeJS.ProcessEnv = Object.fromEntries(SAFE_GIT_ENV.flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: `http.https://${host}/.extraHeader`, GIT_CONFIG_VALUE_0: header,
    GIT_CONFIG_KEY_1: "http.followRedirects", GIT_CONFIG_VALUE_1: "false",
    GIT_CONFIG_KEY_2: "core.hooksPath", GIT_CONFIG_VALUE_2: "/dev/null",
  });
  const hidden = [token, header, Buffer.from(`x-access-token:${token}`).toString("base64")];
  return async (cwd: string, args: string[], timeoutMs = 120_000): Promise<ExecResult> => {
    if (args.some(arg => arg.includes(token))) throw new Error("refusing to pass a credential as a Git argument");
    const result = await runner("git", args, { cwd, env, timeoutMs });
    return { code: result.code, stdout: scrubSecrets(result.stdout, hidden), stderr: scrubSecrets(result.stderr, hidden) };
  };
}
export type GitTransport = ReturnType<typeof gitTransport>;
