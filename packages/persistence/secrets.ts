import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { nowIso } from "../common/canonical.ts";

/**
 * Per-environment and per-runner secrets (remediation item 7.4).
 *
 * Values are write-only: they can be set, replaced and removed, and the server reads them only at the point of use. Nothing
 * here returns a value to a caller other than `resolve`, which the delivery and remote-runner code use.
 *
 * Storage: `secrets.json` in the data directory, apart from `operational.json`, written 0600. Each value is encrypted with
 * AES-256-GCM under a key that lives OUTSIDE the data directory (`DEVSTUDIO_SECRETS_KEY_FILE`, default
 * `~/.config/devstudio/secrets.key`, 0600), with the slot (scope, owner, name) as associated data so a value cannot be moved
 * to another slot. The data directory is what gets copied, backed up, attached to bug reports and read by agents working
 * inside it, so a copy of it alone reveals no secret. Only whether a secret is set, when and by whom is stored in clear.
 */

/**
 * One named secret and where it may be used. `reach` defaults to "controller": the value is read on this server only and never
 * leaves it, so a new kind cannot leak to a runner by accident. "runner-checks" opts a kind in to remote runners: it is handed
 * to the step's checks there (never to the agent's environment, readiness probes or anything else) as the variable `runnerEnv`,
 * with each check's `command` job, and scrubbed from what comes back.
 */
export interface SecretKind { label: string; use: string; reach?: "controller" | "runner-checks"; runnerEnv?: string;
  /** Who may own one (default: environments and runners). A GitHub App's key belongs to its connection and nothing else. */
  scopes?: SecretScopeKind[];
  /** `pem` accepts a PEM block (line breaks allowed, up to 16 KiB); the default is a single token without spaces. */
  format?: "token" | "pem" }

/** The named secrets the server knows. A new kind is one entry here plus the code that uses it. */
export const SECRET_NAMES: Record<string, SecretKind> = {
  // controller-only: a token that can publish must not reach code the agent wrote, which is what a runner's checks run
  "registry-token": {
    label: "Package registry token",
    use: "Publishes a delivered package to its registry, and takes it back down if the delivery is undone. Used on this server only; it is never sent to a runner.",
  },
  // wave1-B5: a GitHub App connection's own secrets. Controller-only; the key signs the short-lived App JWT that mints
  // installation tokens, and neither it nor any token it mints is sent to a runner, a harness, a brief, an event or a log.
  "github-app-private-key": {
    label: "GitHub App private key",
    use: "Signs the short-lived App token that Studio exchanges for repository-scoped installation credentials. Used on this server only.",
    scopes: ["connection"], format: "pem",
  },
  "github-webhook-secret": {
    label: "GitHub webhook secret",
    use: "Verifies that webhook deliveries come from GitHub. Used on this server only.",
    scopes: ["connection"],
  },
  // wave2-B2: a model connection's provider key. Controller-only: it is read to probe the provider and, where the runtime
  // allows it, handed to the model proxy beside the agent's container; never to a harness, a brief, an event or a log.
  "model-provider-key": {
    label: "Model provider key",
    use: "Lets Studio check which models a provider account can use, and lets the model proxy sign requests where the runtime supports it.",
    scopes: ["connection"],
  },
};
/** A key of the kinds a store knows (SECRET_NAMES unless the platform was given others). */
export type SecretName = string;
export type SecretScopeKind = "environment" | "runner" | "connection";
/** Whether a kind may be stored for an owner of this kind. */
export const kindAllows = (kind: SecretKind | undefined, scope: SecretScopeKind) => !!kind && (kind.scopes ?? ["environment", "runner"]).includes(scope);
export interface SecretScope { kind: SecretScopeKind; id: string }
/** What anyone may see about a secret. There is deliberately no value field. */
export interface SecretInfo { name: SecretName; label: string; scope: SecretScope; updatedAt: string; updatedBy: string }
/** Where a resolved value came from, for records and messages. Never the value. */
export type SecretSource = { kind: SecretScopeKind; id: string } | { kind: "server-env"; id: string };

interface Entry { iv: string; tag: string; data: string; updatedAt: string; updatedBy: string }
interface FileShape { version: 1; entries: Record<string, Entry>; revokedPins?: Record<string, string[]> }

const slot = (scope: SecretScope, name: SecretName) => `${scope.kind}:${scope.id}:${name}`;
const OWNER = /^[a-zA-Z0-9_.-]{1,128}$/;

/** Replaces every given value in a text. Used on anything that leaves a process that held a secret. */
export function scrubSecrets(text: string, values: Iterable<string>): string {
  let out = text;
  for (const value of values) if (value.length >= 4) out = out.split(value).join("[secret]");
  return out;
}

export function defaultSecretsKeyFile(env: NodeJS.ProcessEnv = process.env) {
  return env.DEVSTUDIO_SECRETS_KEY_FILE ? resolve(env.DEVSTUDIO_SECRETS_KEY_FILE) : resolve(homedir(), ".config", "devstudio", "secrets.key");
}

/** Throws in plain words when a value cannot be stored. The message never contains the value. */
export function checkSecretValue(value: unknown, format: SecretKind["format"] = "token"): string {
  if (typeof value !== "string" || !value.length) throw new Error("Give the secret's value");
  if (format === "pem") {
    const pem = value.replace(/\r\n/g, "\n").trim();
    if (pem.length > 16384) throw new Error("The key is longer than 16 KiB");
    if (!/^-----BEGIN [A-Z ]*PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+\n-----END [A-Z ]*PRIVATE KEY-----$/.test(pem)) {
      throw new Error("Paste the whole private key, from -----BEGIN to -----END, as GitHub downloaded it");
    }
    return pem + "\n";
  }
  if (value.length > 4096) throw new Error("The secret is longer than 4096 characters");
  if (/\s/.test(value)) throw new Error("The secret contains spaces or line breaks; paste the token alone");
  return value;
}

export class SecretStore {
  readonly path: string;
  private file: FileShape;
  private key?: Buffer;
  private readonly external = new Map<string, { info: SecretInfo; value: string; pin: string }>();

  isRevoked(scope: SecretScope, name: string, pin: string) {
    if (!scope || typeof scope.id !== "string" || !OWNER.test(scope.id) || !this.isKnown(name) ||
        !kindAllows(this.kinds[name], scope.kind)) throw new Error("Invalid cloud secret owner or kind");
    return this.file.revokedPins?.[slot(scope, name)]?.includes(pin);
  }

  /** Explicit migration requires the existing encrypted value to match. A revoked pin stays disabled across restarts. */
  bindExternal(scope: SecretScope, name: string, value: string, pin: string, adoptExisting = false) {
    if (this.isRevoked(scope, name, pin)) return;
    const key = slot(scope, name);
    const plain = checkSecretValue(value, this.kinds[name].format);
    if (this.has(scope, name)) {
      if (this.external.has(key) || !adoptExisting || this.decrypt(scope, name) !== plain) {
        throw new Error("A secret is already bound to this owner and name");
      }
      delete this.file.entries[key];
      this.flush();
    }
    const info = { name, label: this.kinds[name].label, scope: { kind: scope.kind, id: scope.id }, updatedAt: nowIso(), updatedBy: "cloud-provider" };
    this.external.set(key, { info, value: plain, pin });
  }

  private forget(scope: SecretScope, name: string) {
    const key = slot(scope, name);
    const binding = this.external.get(key);
    if (binding) {
      ((this.file.revokedPins ??= {})[key] ??= []).push(binding.pin);
      this.external.delete(key);
    }
    delete this.file.entries[key];
  }

  private requireWritable(scope: SecretScope, name: string) {
    if (this.external.has(slot(scope, name))) throw new Error("This secret is managed through the controller’s cloud configuration");
  }

  /** `kinds`: the named secrets this store accepts; SECRET_NAMES unless a caller (a test) adds an opted-in kind. */
  constructor(dataDir: string, readonly keyFile = defaultSecretsKeyFile(), readonly kinds: Record<string, SecretKind> = SECRET_NAMES, hostKey?: Buffer) {
    for (const [name, kind] of Object.entries(kinds)) {
      if (!/^[a-z][a-z0-9-]{1,47}$/.test(name)) throw new Error(`invalid secret name ${name}`);
      if (kind.reach === "runner-checks" && !/^[A-Z][A-Z0-9_]{1,63}$/.test(kind.runnerEnv ?? "")) throw new Error(`secret ${name} reaches runners but names no variable`);
    }
    this.path = resolve(dataDir, "secrets.json");
    if (hostKey !== undefined) {
      if (hostKey.length !== 32) throw new Error("The desktop host must supply a 32-byte secrets key");
      this.key = Buffer.from(hostKey);
    } else {
      const data = realDir(dataDir), keyDir = realDir(dirname(keyFile));
      if (keyDir === data || keyDir.startsWith(data + sep)) throw new Error("the secrets key must be kept outside the data directory (set DEVSTUDIO_SECRETS_KEY_FILE)");
    }
    this.file = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) as FileShape : { version: 1, entries: {} };
    if (existsSync(this.path)) chmodSync(this.path, 0o600);
  }

  isKnown(name: unknown): name is SecretName { return typeof name === "string" && Object.hasOwn(this.kinds, name); }

  /** Metadata only: which secrets are set, for which environment or runner, and when they last changed. */
  list(scope?: SecretScope): SecretInfo[] {
    const stored = Object.entries(this.file.entries).flatMap(([key, entry]) => {
      const [kind, id, name] = key.split(":") as [SecretScopeKind, string, SecretName];
      if (scope && (scope.kind !== kind || scope.id !== id) || !this.isKnown(name)) return [];
      return [{ name, label: this.kinds[name].label, scope: { kind, id }, updatedAt: entry.updatedAt, updatedBy: entry.updatedBy }];
    });
    for (const { info } of this.external.values()) {
      if (!scope || info.scope.kind === scope.kind && info.scope.id === scope.id) stored.push(structuredClone(info));
    }
    return stored;
  }

  has(scope: SecretScope, name: SecretName) { return this.external.has(slot(scope, name)) || Boolean(this.file.entries[slot(scope, name)]); }

  /** Sets or replaces a value. Returns whether one was there before. */
  set(scope: SecretScope, name: SecretName, value: unknown, by: string): { replaced: boolean; info: SecretInfo } {
    this.requireWritable(scope, name);
    if (!OWNER.test(scope.id)) throw new Error("invalid environment or runner identifier");
    if (!this.isKnown(name)) throw new Error("unknown secret");
    if (!kindAllows(this.kinds[name], scope.kind)) throw new Error(`the ${this.kinds[name].label.toLowerCase()} cannot be set for a ${scope.kind}`);
    const plain = checkSecretValue(value, this.kinds[name].format);
    const key = this.loadKey(true)!;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(slot(scope, name)));
    const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    const replaced = this.has(scope, name);
    this.file.entries[slot(scope, name)] = { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64"), updatedAt: nowIso(), updatedBy: by };
    this.flush();
    return { replaced, info: this.list(scope).find(s => s.name === name)! };
  }

  remove(scope: SecretScope, name: SecretName): boolean {
    if (!this.has(scope, name)) return false;
    this.forget(scope, name);
    this.flush();
    return true;
  }

  /** Removes every secret of one environment or runner (when it is deleted). Returns the names removed. */
  removeAll(scope: SecretScope): SecretName[] {
    const gone = this.list(scope).map(s => s.name);
    for (const name of gone) this.forget(scope, name);
    if (gone.length) this.flush();
    return gone;
  }

  /**
   * The value to use, in this order: the environment's secret, then the runner's, then the server's own environment
   * variable (what publishing always used, so existing `tokenEnv` setups keep working). Undefined when none is set.
   */
  resolve(name: SecretName, where: { environmentId?: string; runnerId?: string }, serverEnv?: { variable: string; env?: NodeJS.ProcessEnv }):
    { value: string; source: SecretSource } | undefined {
    for (const scope of [where.environmentId && { kind: "environment" as const, id: where.environmentId }, where.runnerId && { kind: "runner" as const, id: where.runnerId }]) {
      if (!scope || !this.has(scope, name)) continue;
      return { value: this.decrypt(scope, name), source: scope };
    }
    const value = serverEnv && (serverEnv.env ?? process.env)[serverEnv.variable];
    return value ? { value, source: { kind: "server-env", id: serverEnv!.variable } } : undefined;
  }

  /**
   * What a remote runner's check receives: the secrets of its own environment and its own runner, for kinds whose reach is
   * "runner-checks", keyed by their variable; the environment's value wins as in `resolve`. Never a controller-only kind, never
   * the server's own variables and never another runner's or environment's secrets.
   */
  forRunner(where: { environmentId?: string; runnerId: string }, kinds: Record<string, SecretKind> = this.kinds): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, kind] of Object.entries(kinds)) {
      if (kind.reach !== "runner-checks" || !kind.runnerEnv) continue;
      for (const scope of [where.environmentId && { kind: "environment" as const, id: where.environmentId }, { kind: "runner" as const, id: where.runnerId }]) {
        if (!scope || !this.has(scope, name)) continue;
        out[kind.runnerEnv] = this.decrypt(scope, name as SecretName);
        break;
      }
    }
    return out;
  }

  /**
   * One owner's own value, for controller code that holds it only for the moment it is used (a GitHub App connection's key).
   * Undefined when it is not set. Never for environments or runners: those go through `resolve`, with its fallbacks.
   */
  read(scope: SecretScope & { kind: "connection" }, name: SecretName): string | undefined {
    return this.has(scope, name) ? this.decrypt(scope, name) : undefined;
  }

  /**
   * Every stored value, decrypted, for scrubbing outbound text. Empty when nothing is stored (no key is needed then). A PEM key
   * also contributes each of its body lines, so a fragment of a key is scrubbed too.
   */
  values(): string[] {
    return this.list().flatMap(info => {
      const value = this.decrypt(info.scope, info.name);
      return this.kinds[info.name]?.format === "pem" ? [value, value.trim(), ...value.split("\n").filter(line => line.length >= 32 && !line.startsWith("-----"))] : [value];
    });
  }

  private decrypt(scope: SecretScope, name: SecretName): string {
    const external = this.external.get(slot(scope, name));
    if (external) return external.value;
    const entry = this.file.entries[slot(scope, name)];
    const key = this.loadKey(false);
    if (!key) throw new Error(`the secrets key ${this.keyFile} is missing, so stored secrets cannot be read; set them again`);
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(entry.iv, "base64"));
      decipher.setAAD(Buffer.from(slot(scope, name)));
      decipher.setAuthTag(Buffer.from(entry.tag, "base64"));
      return Buffer.concat([decipher.update(Buffer.from(entry.data, "base64")), decipher.final()]).toString("utf8");
    } catch {
      throw new Error(`the ${(this.kinds[name]?.label ?? name).toLowerCase()} for ${scope.kind} ${scope.id} cannot be read with the current secrets key; set it again`);
    }
  }

  private loadKey(create: boolean): Buffer | undefined {
    if (this.key) return this.key;
    if (!existsSync(this.keyFile)) {
      if (!create) return undefined;
      mkdirSync(dirname(this.keyFile), { recursive: true, mode: 0o700 });
      writeFileSync(this.keyFile, randomBytes(32).toString("base64") + "\n", { mode: 0o600, flag: "wx" });
    }
    if (process.platform !== "win32" && statSync(this.keyFile).mode & 0o077) throw new Error(`the secrets key ${this.keyFile} must be readable by its owner only (chmod 600)`);
    const key = Buffer.from(readFileSync(this.keyFile, "utf8").trim(), "base64");
    if (key.length !== 32) throw new Error(`the secrets key ${this.keyFile} is not a 32-byte base64 key`);
    return (this.key = key);
  }

  private flush() {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.file, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }
}

function realDir(path: string) {
  let dir = resolve(path);
  // the key directory may not exist yet: compare its nearest existing ancestor's real path, plus the rest
  const rest: string[] = [];
  while (!existsSync(dir) && dirname(dir) !== dir) { rest.unshift(dir.slice(dirname(dir).length + 1)); dir = dirname(dir); }
  return resolve(realpathSync(dir), ...rest);
}
