import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DATA_DIR, ensureDir } from "../common/fsutil.ts";
import { sha256 } from "../common/canonical.ts";
import type { ArtifactRef } from "../contracts/index.ts";

/** Local content-addressed artifact store (§38). URIs: artifact://sha256/<hex> */
export class ArtifactStore {
  readonly root: string;
  constructor(dir = DATA_DIR) { this.root = ensureDir(resolve(dir, "artifacts")); }
  put(content: string | Buffer, mediaType = "application/json"): ArtifactRef {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const hex = sha256(buf);
    const dir = ensureDir(resolve(this.root, hex.slice(0, 2)));
    const p = resolve(dir, hex);
    if (!existsSync(p)) writeFileSync(p, buf);
    return { uri: `artifact://sha256/${hex}`, digest: `sha256:${hex}`, mediaType, size: buf.length };
  }
  putJson(value: unknown) { return this.put(JSON.stringify(value, null, 2)); }
  get(uri: string): Buffer | null {
    const hex = uri.replace("artifact://sha256/", "").replace("sha256:", "");
    if (!/^[a-f0-9]{64}$/.test(hex)) return null;
    const p = resolve(this.root, hex.slice(0, 2), hex);
    if (!existsSync(p)) return null;
    const buf = readFileSync(p);
    if (sha256(buf) !== hex) throw new Error(`artifact corruption detected for ${uri}`);
    return buf;
  }
  getJson<T>(uri: string): T | null { const b = this.get(uri); return b ? (JSON.parse(b.toString()) as T) : null; }
}
