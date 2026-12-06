import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export interface InputChannel {
  pid: number;
  send(text: string | null): Promise<void>;
  close(): void;
}
export type StreamExec = (args: string[], line: (stream: "stdout" | "stderr", line: string) => void,
  exit: (code: number | null) => void) => InputChannel;

/** A single non-TTY connection. Losing it never opens another exec against a replacement pod. */
export const streamKubectl: StreamExec = (args, line, exit) => {
  const child = spawn("kubectl", args, { stdio: ["pipe", "pipe", "pipe"] });
  for (const stream of ["stdout", "stderr"] as const) {
    createInterface({ input: child[stream], crlfDelay: Infinity }).on("line", value => line(stream, value));
  }
  let failed = false;
  child.stdin.on("error", () => { failed = true; });
  child.on("error", () => { failed = true; });
  child.once("close", code => exit(failed ? null : code));
  return {
    pid: child.pid ?? -1,
    async send(text) {
      if (failed || !child.stdin.writable || child.stdin.writableEnded) throw new Error("Kubernetes input stream is closed");
      if (text === null) { child.stdin.end(); return; }
      await new Promise<void>((resolve, reject) => child.stdin.write(text, error => error ? reject(error) : resolve()));
    },
    close() {
      child.stdin.destroy();
      if (child.exitCode === null) child.kill("SIGTERM");
    },
  };
};
