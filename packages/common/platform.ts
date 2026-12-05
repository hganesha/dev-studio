import type { Platform } from "../contracts/index.ts";

export function workerPlatform(system: string, machine: string): Platform | undefined {
  const os = system === "win32" ? "windows" : system;
  const architecture = ["amd64", "x64", "x86_64"].includes(machine) ? "amd64"
    : ["arm64", "aarch64"].includes(machine) ? "arm64" : undefined;
  if (!architecture || (os !== "linux" && os !== "darwin" && os !== "windows")) return undefined;
  return { os, architecture };
}

export function nativePlatform(): Platform {
  const platform = workerPlatform(process.platform, process.arch);
  if (!platform) throw new Error("Unsupported native worker " + process.platform + "/" + process.arch);
  return platform;
}
