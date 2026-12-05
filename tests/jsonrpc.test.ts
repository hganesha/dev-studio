import test from "node:test";
import assert from "node:assert/strict";
import { JsonRpcPeer, type JsonObject, type RpcId } from "../adapters/harness-common/jsonrpc.ts";

test("JSON-RPC correlates overlapping calls and dispatches independent inbound requests and notifications", async () => {
  const frames: string[] = [];
  const inbound: Array<[RpcId, string, JsonObject]> = [];
  const notifications: Array<[string, JsonObject]> = [];
  const peer = new JsonRpcPeer({
    name: "test peer", jsonrpc: true, write: async line => { frames.push(line); },
    onRequest: (...args) => { inbound.push(args); }, onNotification: (...args) => { notifications.push(args); },
  });
  const first = peer.call("first", {});
  const second = peer.call("second", {});
  assert.equal(frames[0], '{"jsonrpc":"2.0","id":0,"method":"first","params":{}}\n');
  peer.receive('{"jsonrpc":"2.0","id":1,"result":{"order":2}}');
  peer.receive('{"jsonrpc":"2.0","id":"0","result":{"wrong":"id type"}}');
  peer.receive('{"jsonrpc":"2.0","id":"rpc","method":"permission","params":{"kind":"edit"}}');
  peer.receive('{"jsonrpc":"2.0","method":"update","params":{"count":1}}');
  peer.receive('{"jsonrpc":"2.0","id":0,"result":{"order":1}}');
  assert.deepEqual(await Promise.all([first, second]), [{ order: 1 }, { order: 2 }]);
  assert.deepEqual(inbound, [["rpc", "permission", { kind: "edit" }]]);
  assert.deepEqual(notifications, [["update", { count: 1 }]]);
  await peer.respond("rpc", { outcome: true });
  assert.equal(frames.at(-1), '{"jsonrpc":"2.0","id":"rpc","result":{"outcome":true}}\n');
  peer.close();
});

test("JSON-RPC rejects calls on protocol errors, write failure, timeout, and process close", async () => {
  let writeError = false;
  const peer = new JsonRpcPeer({
    name: "test peer", write: async () => { if (writeError) throw new Error("broken pipe"); },
    onRequest() {}, onNotification() {},
  });
  const failed = peer.call("fail", {});
  peer.receive('{"id":0,"error":{"code":-32601,"message":"method unsupported"}}');
  await assert.rejects(failed, /method unsupported/);
  await assert.rejects(peer.call("slow", {}, 10), /did not answer slow/);
  writeError = true;
  await assert.rejects(peer.call("send", {}), /broken pipe/);
  writeError = false;
  const pending = peer.call("prompt", {}, 0);
  peer.close();
  await assert.rejects(pending, /closed/);
  await assert.rejects(peer.call("late", {}), /closed/);
});
