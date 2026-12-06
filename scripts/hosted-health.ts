import { lstatSync, readFileSync, statfsSync } from "node:fs";
import { pathToFileURL } from "node:url";

interface Options {
  origin: string;
  tokenFile: string;
  volume: string;
  manifest: string;
  maxAgeHours: number;
  minFreeBytes: number;
}

/** Single sample for the supervisor. Never log response bodies, credentials or provider errors. */
export async function sample(options: Options, request = fetch, now = Date.now()) {
  const alerts: string[] = [];
  const { origin, tokenFile, volume, manifest, maxAgeHours, minFreeBytes } = options;
  if (!/^https:\/\//.test(origin) || new URL(origin).origin !== origin ||
      !Number.isSafeInteger(maxAgeHours) || maxAgeHours <= 0 || !Number.isSafeInteger(minFreeBytes) || minFreeBytes < 1) {
    throw Error("Invalid monitoring configuration");
  }
  try {
    const info = lstatSync(tokenFile);
    if (!info.isFile() || info.size > 512 || (info.mode & 0o077)) throw Error();
    const token = readFileSync(tokenFile, "utf8").trim();
    if (!/^[a-zA-Z0-9._~+/-]{32,256}$/.test(token)) throw Error();
    const probe = (authenticated: boolean) => request(origin + "/api/startup", {
      redirect: "error", signal: AbortSignal.timeout(8000), headers: authenticated ? { authorization: "Bearer " + token } : {},
    });
    const anonymous = await probe(false);
    await anonymous.body?.cancel();
    if (anonymous.status !== 401) alerts.push("unexpected-anonymous-access-status");
    const response = await probe(true);
    if (!response.ok) throw Error();
    const ready = await response.json();
    if (ready.status !== "ready" || ready.access !== "authenticated" || ready.capabilities?.native !== false ||
        ready.capabilities?.docker !== false || ready.capabilities?.web !== true) alerts.push("invalid-controller-placement");
  } catch { alerts.push("controller-unavailable"); }
  try {
    const disk = statfsSync(volume, { bigint: true });
    if (disk.bavail * disk.bsize < BigInt(minFreeBytes)) alerts.push("low-disk-space");
  } catch { alerts.push("volume-unavailable"); }
  try {
    const info = lstatSync(manifest);
    if (!info.isFile() || info.size > 65536) throw Error();
    const backup = JSON.parse(readFileSync(manifest, "utf8"));
    if (backup.version !== 1 || !/^[a-f0-9]{64}$/.test(backup.digest) || backup.profile !== volume ||
        !Number.isSafeInteger(backup.files) || backup.files < 1) throw Error();
    if (info.mtimeMs > now + 60_000 || now - info.mtimeMs > maxAgeHours * 3600_000) alerts.push("backup-stale");
  } catch { alerts.push("backup-unavailable"); }
  return alerts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const alerts = await sample({
    origin: env.DEVSTUDIO_PUBLIC_ORIGIN ?? "", tokenFile: env.STUDIO_PROBE_TOKEN_FILE ?? "",
    volume: env.DEVSTUDIO_DATA ?? "", manifest: env.STUDIO_BACKUP_MANIFEST ?? "",
    maxAgeHours: Number(env.STUDIO_MAX_BACKUP_HOURS ?? 26), minFreeBytes: Number(env.STUDIO_MIN_FREE_BYTES ?? 5 * 1024 ** 3),
  }).catch(() => ["monitor-configuration"]);
  console.log(JSON.stringify({ service: "dev-studio", severity: alerts.length ? "critical" : "ok", alerts }));
  process.exitCode = alerts.length ? 2 : 0;
}
