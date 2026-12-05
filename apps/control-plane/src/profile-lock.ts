import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { tryLock } from "fs-native-extensions";
import { STARTUP_VERSION, type LocalSession } from "../../../packages/desktop-host/startup.ts";

type Receipt = Omit<LocalSession, "ownership" | "shutdown">;
interface Owner { kind: "owner"; publish(receipt: Receipt, attachable: boolean): void; withdraw(): void; release(): void }

// The ready file is advisory-locked on Darwin/Linux. On Win32, lock a byte past
// the JSON so that Windows mandatory locks still allow readers to read the JSON.
const lockReady = (fd: number, shared = false) => process.platform === "win32"
  ? tryLock(fd, 1024 * 1024, 1, { shared }) : tryLock(fd, { shared });

function readOwner(path: string): Receipt | undefined {
  let fd: number;
  try { fd = openSync(path, "r+"); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; }
  try {
    // Check the specific inode we read. A receipt left by a killed process is unlocked.
    if (lockReady(fd, true)) return;
    const { attachable, receipt } = JSON.parse(readFileSync(fd, "utf8"));
    if (!attachable) throw new Error("This profile is running as a server. Use its configured Studio URL or a separate desktop data directory.");
    if (receipt?.ready?.version !== STARTUP_VERSION || receipt.ready.status !== "ready") {
      throw new Error("The running controller uses a different startup contract. Stop it and relaunch this profile.");
    }
    const url = new URL(receipt.origin);
    if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || url.origin !== receipt.origin) {
      throw new Error("The running profile did not provide a loopback Studio origin.");
    }
    return { mode: "local", origin: url.origin, api: url.origin + "/api", ready: receipt.ready };
  } finally { closeSync(fd); }
}

/** Each owner holds the same inode until process exit or orderly shutdown. Never unlink the lock. */
export async function claimProfile(dataDir: string, attach: boolean): Promise<Owner | { kind: "attached"; session: Receipt }> {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const fd = openSync(join(dataDir, ".controller.lock"), "a+", 0o600);
  const path = join(dataDir, ".controller-ready.json");
  const deadline = Date.now() + 60_000;
  try {
    while (!tryLock(fd)) {
      if (!attach) throw new Error("This profile already has a running controller.");
      const session = readOwner(path);
      if (session) {
        closeSync(fd);
        return { kind: "attached", session };
      }
      if (Date.now() >= deadline) throw new Error("This profile is busy. Check the original controller for startup errors.");
      await delay(100);
    }
    rmSync(path, { force: true });
    let readyFd: number | undefined;
    function withdraw() {
      if (readyFd !== undefined) {
        closeSync(readyFd);
        readyFd = undefined;
        rmSync(path, { force: true });
      }
    }
    return {
      kind: "owner",
      withdraw,
      publish(receipt, attachable) {
        const tmp = path + ".tmp";
        readyFd = openSync(tmp, "w+", 0o600);
        writeFileSync(readyFd, JSON.stringify({ receipt, attachable }));
        if (!lockReady(readyFd)) throw new Error("Cannot lock the controller readiness record.");
        renameSync(tmp, path);
      },
      release() {
        try { withdraw(); } finally { closeSync(fd); }
      },
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
