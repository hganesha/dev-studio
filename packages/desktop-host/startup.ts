import type { Platform } from "../contracts/index.ts";

// Host-independent launcher API. Local paths are interpreted inside the backend (Darwin or WSL).
export const STARTUP_VERSION = 1;
export interface LocalProfile { mode: "local"; dataDir: string; port?: number }
export interface HostedProfile { mode: "hosted"; origin: string }
export type DesktopProfile = LocalProfile | HostedProfile;

export interface ControllerReady {
  version: typeof STARTUP_VERSION;
  instanceId: string;
  status: "ready";
  backend: { os: Platform["os"]; arch: Platform["architecture"] };
  access: "loopback" | "authenticated";
  capabilities: { web: boolean; native: boolean; docker: boolean; harnesses: string[] };
}
export interface StudioEndpoint { origin: string; api: string }
export interface LocalSession extends StudioEndpoint {
  mode: "local";
  ownership: "started" | "attached";
  ready: ControllerReady;
  /** Only the host that started the backend may stop it. */
  shutdown?: () => Promise<void>;
}
export interface DesktopHost {
  startOrAttach(profile: LocalProfile): Promise<LocalSession>;
  resolveRepositoryPath(selectedPath: string): Promise<string>;
  /** Opaque reference in this host's credential store. Never pass values in the startup report. */
  credentialReference(name: string): Promise<string | undefined>;
}

export async function openProfile(profile: DesktopProfile, host: Pick<DesktopHost, "startOrAttach">) {
  if (profile.mode === "local") return host.startOrAttach(profile);
  const url = new URL(profile.origin);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Choose an HTTPS Studio origin, or HTTP on loopback, without credentials, path, query or fragment.");
  }
  return { mode: "hosted" as const, origin: url.origin, api: url.origin + "/api" };
}
