export type JsonObject = Record<string, unknown>;
export type RpcId = number | string;

interface PeerOptions {
  name: string;
  write(line: string): Promise<void>;
  onRequest(id: RpcId, method: string, params: JsonObject): void;
  onNotification(method: string, params: JsonObject): void;
  /** Codex omits the JSON-RPC version member. ACP uses a 2.0 envelope. */
  jsonrpc?: boolean;
}

interface PendingCall {
  resolve(value: JsonObject): void;
  reject(error: Error): void;
  timeout?: NodeJS.Timeout;
}

const object = (value: unknown): JsonObject =>
  value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};

/** The runtime delivers one stdout line at a time and owns the subprocess lifecycle. */
export class JsonRpcPeer {
  private pending = new Map<RpcId, PendingCall>();
  private nextId = 0;
  private closed = false;

  constructor(private options: PeerOptions) {}

  private async write(message: JsonObject) {
    if (this.closed) throw new Error(this.options.name + " closed");
    const envelope = this.options.jsonrpc ? { jsonrpc: "2.0", ...message } : message;
    await this.options.write(JSON.stringify(envelope) + "\n");
  }

  call(method: string, params: JsonObject, timeoutMs = 15_000): Promise<JsonObject> {
    if (this.closed) return Promise.reject(new Error(this.options.name + " closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timeout = timeoutMs > 0 ? setTimeout(() => {
        this.settle(id, {}, new Error(this.options.name + " did not answer " + method));
      }, timeoutMs) : undefined;
      this.pending.set(id, { resolve, reject, timeout });
      this.write({ id, method, params }).catch(error => this.settle(id, {}, error));
    });
  }

  notify(method: string, params?: JsonObject) { return this.write({ method, params }); }
  respond(id: RpcId, result: object) { return this.write({ id, result }); }
  reject(id: RpcId, code: number, message: string) { return this.write({ id, error: { code, message } }); }

  receive(line: string) {
    if (this.closed || line.length > 1024 * 1024) return;
    let message: JsonObject;
    try { message = object(JSON.parse(line)); } catch { return; }
    if (this.options.jsonrpc && message.jsonrpc !== "2.0") return;
    const id = message.id;
    const validId = typeof id === "string" || typeof id === "number";
    if (typeof message.method === "string") {
      if (validId) this.options.onRequest(id, message.method, object(message.params));
      else if (id === undefined) this.options.onNotification(message.method, object(message.params));
    } else if (validId && ("result" in message || "error" in message)) {
      const detail = object(message.error).message;
      const error = message.error ? new Error(typeof detail === "string" ? detail : this.options.name + " request failed") : undefined;
      this.settle(id, object(message.result), error);
    }
  }

  private settle(id: RpcId, value: JsonObject, error?: Error) {
    const call = this.pending.get(id);
    if (!call) return;
    this.pending.delete(id);
    clearTimeout(call.timeout);
    if (error) call.reject(error);
    else call.resolve(value);
  }

  close() {
    this.closed = true;
    for (const id of this.pending.keys()) this.settle(id, {}, new Error(this.options.name + " closed"));
  }
}
