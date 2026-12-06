import { createHash, createHmac } from "node:crypto";
import { chownSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { IncomingMessage } from "node:http";
import { parseCredentials } from "../../apps/control-plane/src/access.ts";

export interface Tenant {
  id: string;
  host: string;
  port: number;
  maxExecutions: number;
  github: { appId: number; installationId: number; owner: string };
  oidc?: { issuer: string; clientId: string };
}

function fields(value: any, keys: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k))) {
    throw Error("Invalid installation fields");
  }
}
function tenant(value: any): Tenant {
  fields(value, ["id", "host", "port", "maxExecutions", "github", "oidc"]);
  fields(value.github, ["appId", "installationId", "owner"]);
  const { id, host, port, maxExecutions, github, oidc } = value;
  if (typeof id !== "string" || !/^[a-z][a-z0-9-]{0,19}$/.test(id) || id === "local" ||
      typeof host !== "string" || host.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host) ||
      !Number.isInteger(port) || port < 1024 || port > 65535 ||
      !Number.isSafeInteger(maxExecutions) || maxExecutions < 0 ||
      ![github.appId, github.installationId].every(n => Number.isSafeInteger(n) && n > 0) ||
      typeof github.owner !== "string" || !/^[a-z0-9][a-z0-9-]{0,38}$/.test(github.owner)) throw Error("Invalid tenant, host, quota or GitHub binding");
  if (oidc !== undefined) {
    fields(oidc, ["issuer", "clientId"]);
    const issuer = new URL(oidc.issuer);
    if (issuer.protocol !== "https:" || issuer.username || issuer.password || issuer.search || issuer.hash ||
        typeof oidc.clientId !== "string" || !oidc.clientId.trim()) throw Error("Invalid tenant OIDC client");
  }
  return value;
}

function directory(path: string, restricted = true) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || realpathSync(path) !== path || (restricted && stat.mode & 0o077)) throw Error("Use a dedicated, private, canonical directory: " + path);
  return path;
}
function read(path: string) {
  const st = lstatSync(path);
  if (!st.isFile() || st.nlink !== 1 || st.mode & 0o077 || st.size > 1024 * 1024) throw Error("Expected an owner-only installation file without links: " + path);
  return readFileSync(path, "utf8").trim();
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
function credentials(t: Tenant, dir: string, unique: (kind: string, value: string) => void) {
  const keyText = read(join(dir, "secrets.key"));
  const key = Buffer.from(keyText, "base64");
  if (key.length !== 32 || key.toString("base64") !== keyText) throw Error("Expected a canonical 32-byte base64 key");
  unique("encryption key", keyText);
  const auth = read(join(dir, "identities.json"));
  const { credentials } = parseCredentials(JSON.parse(auth));
  if (!credentials.some(c => c.identity.role === "admin")) throw Error("Tenant needs an administrator");
  for (const { identity, digest, oidcSubject } of credentials) {
    if (digest) unique("credential", digest.toString("hex"));
    if (identity.role === "runner") {
      if (identity.poolId !== t.id || !identity.runnerId?.startsWith(t.id + "-")) throw Error("Runner must be assigned to its tenant pool and ID prefix");
      unique("runner", identity.runnerId);
    }
    if (oidcSubject) {
      if (!t.oidc) throw Error("OIDC subject requires tenant issuer");
      unique("OIDC grant", JSON.stringify([new URL(t.oidc.issuer).href, oidcSubject]));
    }
  }
  let oidc = "";
  if (t.oidc) {
    oidc = read(join(dir, "oidc.secret"));
    if (!oidc) throw Error("Empty OIDC client secret");
    unique("client secret", hash(oidc));
    unique("OIDC client", JSON.stringify([new URL(t.oidc.issuer).href, t.oidc.clientId]));
  }
  return { key, fingerprint: hash(JSON.stringify([keyText, auth, oidc])) };
}

function site(t: Tenant) {
  return [
    "https://" + t.host + " {",
    "  header {",
    '    Strict-Transport-Security "max-age=31536000"',
    '    Referrer-Policy "no-referrer"',
    '    X-Content-Type-Options "nosniff"',
    "  }",
    "  reverse_proxy 127.0.0.1:" + t.port + " {",
    "    header_up Host " + t.host,
    "    header_up -X-DevStudio-Tenant",
    "    header_up -Forwarded",
    "    flush_interval -1",
    "  }",
    "}", "",
  ].join("\n");
}

/** Offline administrator step. No HTTP service or tenant process reads the fleet manifest. */
export function renderInstallations(manifest: unknown, configRoot: string, stateRoot: string, serviceUid?: (id: string) => number) {
  fields(manifest, ["version", "tenants"]);
  const data = manifest as { version: number; tenants: unknown[] };
  if (data.version !== 1 || !Array.isArray(data.tenants) || !data.tenants.length) throw Error("Expected a nonempty version 1 tenant manifest");
  const config = directory(resolve(configRoot), false), state = directory(resolve(stateRoot), false);
  if ([config, state].some(root => root === "/" || (config + sep).startsWith(state + sep) || (state + sep).startsWith(config + sep))) throw Error("Use separate configuration and state roots");
  const seen = new Set<string>();
  const unique = (kind: string, value: string) => {
    const key = JSON.stringify([kind, value]);
    if (seen.has(key)) throw Error("Duplicate tenant " + kind);
    seen.add(key);
  };
  const entries = data.tenants.map(input => {
    const t = tenant(input);
    for (const [name, value] of Object.entries({ id: t.id, host: t.host, port: t.port, ...t.github })) unique(name, String(value));
    const dir = directory(join(config, t.id));
    const home = directory(join(state, t.id));
    const uid = serviceUid?.(t.id);
    if (serviceUid) {
      if (!uid || !Number.isSafeInteger(uid) || lstatSync(dir).uid !== uid || lstatSync(home).uid !== uid) {
        throw Error("Tenant requires matching, unprivileged service account ownership");
      }
      unique("service account", String(uid));
    }
    const { fingerprint } = credentials(t, dir, unique);
    return { dir, record: { version: 1, tenant: t, stateRoot: state, fingerprint, uid } };
  });
  // Validate the entire fleet before replacing any per-service record.
  for (const { dir, record } of entries) {
    const path = join(dir, "controller.json");
    const pending = path + "." + process.pid;
    writeFileSync(pending, JSON.stringify(record) + "\n", { mode: 0o600, flag: "wx" });
    if (process.getuid?.() === 0) {
      const owner = lstatSync(dir);
      chownSync(pending, owner.uid, owner.gid);
    }
    renameSync(pending, path);
  }
  return entries.map(entry => site(entry.record.tenant)).join("\n");
}

export function loadInstallation(file: string) {
  const dir = directory(dirname(resolve(file)));
  const record = JSON.parse(read(resolve(file)));
  fields(record, ["version", "tenant", "stateRoot", "fingerprint", "uid"]);
  if (record.uid !== undefined && (record.uid !== process.getuid?.() || !record.uid)) throw Error("Wrong tenant service account");
  const t = tenant(record.tenant);
  if (record.version !== 1 || basename(dir) !== t.id || basename(file) !== "controller.json") throw Error("Tenant service identity mismatch");
  const { fingerprint, key } = credentials(t, dir, () => {});
  if (fingerprint !== record.fingerprint) throw Error("Installation credentials changed. Validate the fleet and regenerate its records.");
  const home = directory(join(directory(record.stateRoot, false), t.id));
  const profile = join(home, "data");
  const keyFile = join(dir, "secrets.key");
  const binding = createHmac("sha256", key).update(JSON.stringify([t.id, t.host, t.github.appId, t.github.installationId, t.github.owner])).digest("hex");
  function verifyProfile(path: string, initialize = false) {
    if (initialize && !existsSync(path)) mkdirSync(path, { mode: 0o700 });
    directory(path);
    const seal = join(path, ".tenant-binding");
    if (initialize && !readdirSync(path).length) writeFileSync(seal, binding, { mode: 0o600, flag: "wx" });
    if (!existsSync(seal) || read(seal) !== binding) throw Error("Profile belongs to another installation or key");
  }
  function subdir(name: "tmp" | "cache" | "backups") {
    const path = join(home, name);
    if (!existsSync(path)) mkdirSync(path, { mode: 0o700 });
    return directory(path);
  }
  const env: Record<string, string> = {
    HOME: home, PATH: "/usr/local/bin:/usr/bin:/bin", TMPDIR: subdir("tmp"), XDG_CACHE_HOME: subdir("cache"),
    DEVSTUDIO_DATA: profile, DEVSTUDIO_AUTH_FILE: join(dir, "identities.json"), DEVSTUDIO_SECRETS_KEY_FILE: keyFile,
    DEVSTUDIO_PUBLIC_ORIGIN: "https://" + t.host, DEVSTUDIO_HOSTED: "1",
    ...(t.oidc && { DEVSTUDIO_OIDC_ISSUER: t.oidc.issuer, DEVSTUDIO_OIDC_CLIENT_ID: t.oidc.clientId, DEVSTUDIO_OIDC_CLIENT_SECRET_FILE: join(dir, "oidc.secret") }),
  };
  function bindSnapshot(snapshot: string, create = false) {
    directory(snapshot);
    const expected = createHmac("sha256", key).update(binding).update(read(join(snapshot, "manifest.json"))).digest("hex");
    const path = join(snapshot, ".tenant-backup");
    if (create) writeFileSync(path, expected, { mode: 0o600, flag: "wx" });
    else if (read(path) !== expected) throw Error("Snapshot does not match this installation and key");
  }
  return { tenant: t, env, profile, verifyProfile, subdir, bindSnapshot };
}

export function tenantHost(req: IncomingMessage, host: string) {
  if (!req.url?.startsWith("/") || req.url.startsWith("//") || req.headers.host !== host ||
      req.headers["x-devstudio-tenant"] !== undefined || req.headers.forwarded !== undefined ||
      (req.headers["x-forwarded-host"] !== undefined && req.headers["x-forwarded-host"] !== host)) return false;
  return req.headersDistinct.host?.length === 1;
}
