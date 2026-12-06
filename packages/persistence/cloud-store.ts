import { lstatSync, readFileSync } from "node:fs";
import { digestOf } from "../common/canonical.ts";
import { checkReference, type WorkspaceObject } from "../artifact-store/workspace-objects.ts";
import { run } from "../common/fsutil.ts";
import type { SecretScope, SecretStore } from "./secrets.ts";

type Provider =
  | { provider: "aws"; region: string }
  | { provider: "azure" }
  | { provider: "gcp"; project: string };
type Bucket = Provider & { bucket: string; account?: string; kmsKeyId?: string };
type SecretRef = Provider & { name: string; version: string; vault?: string };
export interface StoreConfig {
  workspaces: Record<string, Bucket>;
  key?: SecretRef;
  secrets?: { scope: SecretScope; name: string; ref: SecretRef; adoptExisting?: boolean }[];
}

type Cli = (command: string, args: string[], options: { timeoutMs: number }) => Promise<{ code: number; stdout: string }>;
const valid = (input: unknown, pattern: RegExp) => typeof input === "string" && pattern.test(input);
const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
function checkProvider(target: Provider) {
  if (!target || !["aws", "azure", "gcp"].includes(target.provider) ||
      target.provider === "aws" && !valid(target.region, /^[a-z0-9][a-z0-9-]{1,48}$/) ||
      target.provider === "gcp" && !valid(target.project, identifier)) throw new Error("Invalid cloud storage provider or region");
}
function checkBucket(target: Bucket) {
  checkProvider(target);
  if (!valid(target.bucket, /^[a-z0-9][a-z0-9._-]{1,221}[a-z0-9]$/) ||
      target.provider === "azure" && !valid(target.account, /^[a-z0-9]{3,24}$/) ||
      target.kmsKeyId !== undefined && (target.provider === "azure" ||
        target.provider === "aws" && !valid(target.kmsKeyId, /^(?:alias\/[a-zA-Z0-9/_-]+|(?:arn:[a-z0-9-]+:kms:[a-z0-9-]+:[0-9]{12}:key\/)?(?:[a-f0-9-]{36}|mrk-[a-f0-9]{32}))$/) ||
        target.provider === "gcp" && !valid(target.kmsKeyId, /^projects\/[a-z0-9-]+\/locations\/[a-z0-9-]+\/keyRings\/[a-zA-Z0-9_-]+\/cryptoKeys\/[a-zA-Z0-9_-]+$/))) {
    throw new Error("Invalid cloud storage bucket, account or encryption key reference");
  }
}

function checkSecret(target: SecretRef) {
  checkProvider(target);
  if (target.provider === "azure" && (!valid(target.vault, identifier) || !valid(target.name, identifier) || !valid(target.version, /^[a-fA-F0-9]{32}$/)) ||
      target.provider === "gcp" && (!valid(target.name, identifier) || !valid(target.version, /^[1-9][0-9]{0,18}$/)) ||
      target.provider === "aws" && (!valid(target.name, /^[A-Za-z0-9/][A-Za-z0-9/_.:+@=-]{0,511}$/) || !valid(target.version, /^[A-Za-z0-9-]{32,64}$/))) {
    throw new Error("Invalid or unversioned cloud secret reference");
  }
}

/** Only operator-configured destinations are used. The controller CLI authenticates with its workload identity. */
export class CloudStore {
  static fromEnvironment(env: NodeJS.ProcessEnv = process.env) {
    const file = env.DEVSTUDIO_CLOUD_STORE_FILE;
    if (!file) return;
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024 || (process.platform !== "win32" && stat.mode & 0o077)) {
      throw new Error("DEVSTUDIO_CLOUD_STORE_FILE must be a private regular file");
    }
    let config: StoreConfig;
    try { config = JSON.parse(readFileSync(file, "utf8")); }
    catch { throw new Error("Could not read cloud storage configuration"); }
    return new CloudStore(config);
  }

  constructor(private config: StoreConfig, private cli: Cli = run) {
    if (!config?.workspaces || typeof config.workspaces !== "object" || Array.isArray(config.workspaces) ||
        config.secrets !== undefined && !Array.isArray(config.secrets)) throw new Error("Invalid cloud storage configuration");
    for (const [workspace, bucket] of Object.entries(config.workspaces)) {
      if (!valid(workspace, /^[a-z0-9][a-z0-9-]{0,39}$/)) throw new Error("Invalid cloud workspace ID");
      checkBucket(bucket);
    }
    if (config.key !== undefined) checkSecret(config.key);
    for (const binding of config.secrets ?? []) {
      if (!binding || binding.adoptExisting !== undefined && typeof binding.adoptExisting !== "boolean") throw new Error("Invalid secret binding");
      checkSecret(binding.ref);
    }
  }

  private async invoke(command: string, args: string[], purpose: string) {
    try {
      const result = await this.cli(command, args, { timeoutMs: 120_000 });
      if (!result.code) return result.stdout;
    } catch { /* A provider error can contain echoed credentials or payloads. */ }
    throw new Error(command + " could not " + purpose + ". Check the controller identity, permissions and provider configuration.");
  }

  private async resolve(ref: SecretRef) {
    if (ref.provider === "gcp") {
      const result = await this.invoke("gcloud", ["secrets", "versions", "access", ref.version, "--secret", ref.name,
        "--project", ref.project, "--quiet"], "read the pinned secret");
      return result.replace(/\r?\n$/, "");
    }
    const output = ref.provider === "aws"
      ? await this.invoke("aws", ["secretsmanager", "get-secret-value", "--secret-id", ref.name, "--version-id", ref.version,
        "--region", ref.region, "--query", "SecretString", "--output", "json", "--no-cli-pager"], "read the pinned secret")
      : await this.invoke("az", ["keyvault", "secret", "show", "--vault-name", ref.vault!, "--name", ref.name, "--version", ref.version,
        "--query", "value", "--output", "json", "--only-show-errors"], "read the pinned secret");
    try {
      const value = JSON.parse(output);
      if (typeof value === "string") return value;
    } catch { /* Redact parser errors as well. */ }
    throw new Error("The pinned provider secret must be a string");
  }

  async key() {
    if (!this.config.key) return;
    const text = (await this.resolve(this.config.key)).trim();
    const key = Buffer.from(text, "base64");
    if (key.length !== 32 || text !== key.toString("base64")) throw new Error("Expected a base64-encoded 32-byte controller key");
    return key;
  }

  async bindSecrets(store: SecretStore, { allowMigration = true } = {}) {
    for (const { scope, name, ref, adoptExisting } of this.config.secrets ?? []) {
      const pin = digestOf(ref);
      if (!store.isRevoked(scope, name, pin)) store.bindExternal(scope, name, await this.resolve(ref), pin, allowMigration && adoptExisting);
    }
  }

  destination(workspace: string) {
    if (!Object.hasOwn(this.config.workspaces, workspace)) throw new Error("No cloud storage destination is assigned to this workspace");
    return this.config.workspaces[workspace];
  }

  async copy(action: "upload" | "download", ref: WorkspaceObject, path: string) {
    checkReference(ref.workspace, ref);
    const target = this.destination(ref.workspace);
    const name = "studio/" + ref.workspace + "/" + ref.kind + "/" + ref.expiresAt + "." + ref.sha256;
    const purpose = action + " the workspace object";
    if (target.provider === "azure") {
      await this.invoke("az", ["storage", "blob", action, "--account-name", target.account!, "--container-name", target.bucket,
        "--name", name, "--file", path, "--overwrite", "true", "--auth-mode", "login", "--only-show-errors", "--output", "none"], purpose);
      return;
    }
    const url = (target.provider === "aws" ? "s3" : "gs") + "://" + target.bucket + "/" + name;
    const paths = action === "upload" ? [path, url] : [url, path];
    const kms = action === "upload" && target.kmsKeyId;
    if (target.provider === "aws") {
      await this.invoke("aws", ["s3", "cp", ...paths, "--region", target.region, "--only-show-errors",
        ...(kms ? ["--sse", "aws:kms", "--sse-kms-key-id", kms] : [])], purpose);
    } else {
      await this.invoke("gcloud", ["storage", "cp", ...paths, "--project", target.project, "--quiet",
        ...(kms ? ["--encryption-key", kms] : [])], purpose);
    }
  }
}
