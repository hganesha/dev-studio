import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

/** Validate the destination before reading credentials, including inventory-only registrations. */
export function runnerApi(value: string, authenticated: boolean) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || !["http:", "https:"].includes(url.protocol)) {
    throw new Error("expected a controller API URL without credentials, query or fragment");
  }
  if (authenticated && url.protocol !== "https:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error("runner credentials require HTTPS outside loopback");
  }
  return url.href.replace(/\/$/, "");
}

/** Open on every request so atomic rotation works without restarting or injecting the token into child environments. */
export function readRunnerToken(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 258 || (process.platform !== "win32" && (st.mode & 0o077))) {
      throw new Error("runner token must be a private regular file (mode 0600)");
    }
    const token = readFileSync(fd, "utf8").trim();
    if (!/^[a-zA-Z0-9._~+/-]{32,256}$/.test(token)) throw new Error("invalid runner token file");
    return token;
  } finally { closeSync(fd); }
}
