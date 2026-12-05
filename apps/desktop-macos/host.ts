import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { DesktopHost, LocalProfile } from "../../packages/desktop-host/startup.ts";

/** The native launcher reads this Keychain service into a private pipe for its own backend. */
export const keychainService = "com.devstudio.desktop.profile-key";

export class MacHost implements DesktopHost {
  constructor(private readonly profileDir: string, private readonly profileKey?: Buffer) {}

  async startOrAttach(profile: LocalProfile) {
    if (process.platform !== "darwin") throw new Error("This launcher requires macOS.");
    if (profile.dataDir !== this.profileDir || this.profileKey?.length !== 32) throw new Error("No key for this profile.");
    const { startController, supervise } = await import("../control-plane/src/controller.ts");
    const session = await startController({
      host: "127.0.0.1", port: profile.port ?? 0, dataDir: profile.dataDir, desktop: true, secretsKey: this.profileKey,
    });
    supervise(session);
    return session;
  }

  async resolveRepositoryPath(selected: string) {
    if (!isAbsolute(selected)) throw new Error("Choose a repository folder using its full path.");
    const path = await realpath(selected);
    if (!(await stat(path)).isDirectory()) throw new Error("Choose a repository folder.");
    return path;
  }

  async credentialReference(name: string) {
    return name === "profile-key" ? "keychain://" + keychainService + "/" + encodeURIComponent(this.profileDir) : undefined;
  }
}
