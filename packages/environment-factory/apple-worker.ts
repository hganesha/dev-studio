import { run } from "../common/fsutil.ts";

// Distinct, idle iOS devices with installed runtimes. Ignore watchOS, booted
// personal devices and unavailable placeholders from deleted runtimes.
export function simulatorCount(json: string): number {
  const ids = new Set<string>();
  try {
    const devices = JSON.parse(json).devices;
    for (const [runtime, rows] of Object.entries(devices)) {
      if (!/^com\.apple\.CoreSimulator\.SimRuntime\.iOS-\d/.test(runtime) || !Array.isArray(rows)) continue;
      for (const row of rows) if (row?.isAvailable === true && row.state === "Shutdown" && typeof row.udid === "string" && row.udid) ids.add(row.udid);
    }
  } catch { return 0; }
  return ids.size;
}

export async function appleInventory() {
  const [sdk, devices] = await Promise.all([
    run("/usr/bin/xcrun", ["--sdk", "iphonesimulator", "--show-sdk-version"], { timeoutMs: 8000 }),
    run("/usr/bin/xcrun", ["simctl", "list", "devices", "available", "--json"], { timeoutMs: 8000 }),
  ]);
  const version = sdk.code === 0 && /^\d+(?:\.\d+)*$/.test(sdk.stdout.trim()) ? sdk.stdout.trim() : undefined;
  const iosSimulators = version && !devices.code ? simulatorCount(devices.stdout) : 0;
  return { iosSimulators, hardware: [...(version ? ["sdk.iphonesimulator@" + version] : []), ...(iosSimulators ? ["simulator.ios"] : [])] };
}
