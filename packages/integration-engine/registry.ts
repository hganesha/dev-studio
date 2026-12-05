import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../common/fsutil.ts";

/** Where a step's package goes. The registry is always named by the plan; there is no default and nothing is published without it. */
export interface PublishTarget { registry: string; tokenEnv?: string; tag?: string }
export interface PackageIdentity { name: string; version: string }

/**
 * Publishes the package at the root of an integrated checkout to a registry that speaks the npm protocol, and takes a version
 * back down again. The credential is given by the caller (an environment's or runner's secret, see
 * packages/persistence/secrets.ts) or, when none is given, read from the environment variable the plan names. It is only
 * ever written to a temporary configuration file that is removed straight away; it is never logged or stored.
 */
export interface PackagePublisher {
  /** Name and version declared by the checkout's package.json. */
  identify(checkout: string): PackageIdentity;
  /** Throws, in plain words, when the target is malformed or its credential is not available. */
  ready(target: PublishTarget, token?: string): void;
  exists(target: PublishTarget, identity: PackageIdentity, token?: string): Promise<boolean>;
  publish(checkout: string, target: PublishTarget, identity: PackageIdentity, token?: string): Promise<void>;
  unpublish(target: PublishTarget, identity: PackageIdentity, token?: string): Promise<void>;
}

export const tokenVariable = (target: PublishTarget) => target.tokenEnv ?? "DEVSTUDIO_NPM_TOKEN";

const tokenOf = (target: PublishTarget, given?: string) => {
  const name = tokenVariable(target);
  const token = given ?? process.env[name];
  if (!token || /[\s\r\n]/.test(token)) throw new Error(given !== undefined ? `the registry token for ${target.registry} is not usable` : `set ${name} to publish packages to ${target.registry}`);
  return token;
};

export function validateTarget(target: PublishTarget) {
  let url: URL;
  try { url = new URL(target.registry); } catch { throw new Error("publish.registry must be a URL"); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw new Error("publish.registry must be an http(s) URL without credentials");
  if (url.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("publish.registry must use https unless it is on this machine");
  if (target.tokenEnv !== undefined && !/^[A-Z][A-Z0-9_]{2,63}$/.test(target.tokenEnv)) throw new Error("publish.tokenEnv must be an environment variable name");
  if (target.tag !== undefined && !/^[a-z][a-z0-9._-]{0,31}$/.test(target.tag)) throw new Error("publish.tag must be a short lowercase tag");
}

export class NpmPublisher implements PackagePublisher {
  identify(checkout: string): PackageIdentity {
    const file = join(checkout, "package.json");
    if (!existsSync(file)) throw new Error("the repository has no package.json at its root, so there is no package to publish");
    const manifest = JSON.parse(readFileSync(file, "utf8")) as { name?: string; version?: string; private?: boolean };
    if (manifest.private) throw new Error("package.json is marked private, so it cannot be published");
    if (!manifest.name || !/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(manifest.name)) throw new Error("package.json has no valid package name");
    if (!manifest.version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(manifest.version)) throw new Error("package.json has no valid version");
    return { name: manifest.name, version: manifest.version };
  }

  ready(target: PublishTarget, token?: string) { validateTarget(target); tokenOf(target, token); }

  private base(target: PublishTarget) { return target.registry.replace(/\/+$/, ""); }

  async exists(target: PublishTarget, { name, version }: PackageIdentity, token?: string) {
    const credential = token ?? process.env[tokenVariable(target)];
    const response = await fetch(`${this.base(target)}/${name.replace("/", "%2f")}`, {
      headers: { accept: "application/vnd.npm.install-v1+json, application/json", ...(credential ? { authorization: `Bearer ${credential}` } : {}) },
      signal: AbortSignal.timeout(20_000), redirect: "error",
    });
    if (response.status === 404) return false;
    if (!response.ok) throw new Error(`could not look up ${name} in the registry (HTTP ${response.status})`);
    return Boolean(((await response.json()) as { versions?: Record<string, unknown> }).versions?.[version]);
  }

  private async npm(args: string[], target: PublishTarget, cwd?: string, given?: string) {
    const dir = mkdtempSync(join(tmpdir(), "devstudio-npm-"));
    try {
      const url = new URL(this.base(target) + "/");
      const rc = join(dir, "npmrc");
      const token = tokenOf(target, given);
      writeFileSync(rc, `registry=${url.href}\n//${url.host}${url.pathname}:_authToken=${token}\n`, { mode: 0o600 });
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: dir, npm_config_userconfig: rc, npm_config_globalconfig: join(dir, "none"), npm_config_update_notifier: "false", npm_config_audit: "false", npm_config_fund: "false" };
      const result = await run("npm", args, { cwd, env, timeoutMs: 120_000 });
      // the output may echo configuration; never pass it on unfiltered
      const clean = (text: string) => text.split("\n").filter(line => !/authToken|_auth|Bearer/i.test(line)).join("\n").split(token).join("[secret]").trim().slice(0, 400);
      if (result.code) throw new Error(clean(result.stderr) || clean(result.stdout) || `npm exited with ${result.code}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  async publish(checkout: string, target: PublishTarget, _identity: PackageIdentity, token?: string) {
    // scripts in the repository are not run: what is published is what was checked, not what a hook produces
    await this.npm(["publish", "--ignore-scripts", "--registry", target.registry, "--tag", target.tag ?? "latest"], target, checkout, token);
  }

  async unpublish(target: PublishTarget, { name, version }: PackageIdentity, token?: string) {
    await this.npm(["unpublish", `${name}@${version}`, "--force", "--registry", target.registry], target, undefined, token);
  }
}
