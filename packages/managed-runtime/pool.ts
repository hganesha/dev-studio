import { randomBytes, randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { sha256 } from "../common/canonical.ts";
import type { RunnerRegistration } from "../contracts/index.ts";
import type { PoolDriver, PoolInstance, PoolPolicy } from "./contracts.ts";

export interface PoolState {
  runners(): RunnerRegistration[];
  busy(runnerId: string): boolean;
  online(runnerId: string): boolean;
}
const runnerId = (vm: PoolInstance) => "vm-" + vm.vmId;

/** A provider instance is a candidate for enrollment. It cannot become schedulable by self-reporting its pool. */
export class WorkerPool {
  private issued = new Map<string, number>();
  private tickets = new Map<string, { id: string; expiresAt: number }>();
  private idle = new Map<string, number>();
  private disconnectedSince = new Map<string, number>();
  private draining = new Set<string>();
  private observed = new Map<string, PoolInstance>();
  private observedAt = 0;
  private pending?: Promise<void>;
  private timer?: NodeJS.Timeout;

  constructor(readonly policy: PoolPolicy, private driver: PoolDriver, private state: PoolState) {
    const { maxWorkers, idleMs, startupMs, lifetimeMs } = policy;
    if (!/^[a-z0-9-]{1,50}$/.test(policy.poolId) || policy.poolId === "local" || !policy.workspaceId ||
        policy.trust !== "standard" || policy.platform?.os !== "linux" || !["amd64", "arm64"].includes(policy.platform.architecture) ||
        ![maxWorkers, idleMs, startupMs, lifetimeMs].every(n => Number.isSafeInteger(n) && n > 0) ||
        lifetimeMs <= startupMs || idleMs < 60_000 || maxWorkers > 100) throw new Error("invalid managed worker policy");
  }
  start(report: (message: string) => void) {
    const tick = () => void this.reconcile().catch(() => report("managed pool reconciliation failed"));
    tick();
    this.timer = setInterval(tick, 20_000).unref();
  }
  stop() { clearInterval(this.timer); }

  challenge() {
    for (const [nonce, expiry] of this.issued) if (expiry <= Date.now()) this.issued.delete(nonce);
    if (this.issued.size >= 512) throw new Error("too many enrollment requests");
    const nonce = randomInt(1_000_000_000, 10_000_000_000).toString();
    this.issued.set(nonce, Date.now() + 60_000);
    return { nonce };
  }

  async enroll(proof: string, nonce: string) {
    const until = this.issued.get(nonce);
    this.issued.delete(nonce);
    if (!until || until <= Date.now()) return;
    const identity = await this.driver.authenticate(proof, nonce);
    const now = Date.now();
    if (until <= now || !identity || !Number.isSafeInteger(identity.expiresAt) || identity.expiresAt <= now) return;
    const id = "vm-" + identity.vmId;
    const vm = this.observed.get(id);
    if (!vm || vm.state !== "ready" || this.observedAt < Date.now() - 90_000) return;
    const token = randomBytes(32).toString("hex");
    const expiresAt = Math.min(identity.expiresAt, now + 10 * 60_000);
    // Keep only a brief overlap while the worker atomically replaces its ticket.
    for (const ticket of this.tickets.values()) {
      if (ticket.id === id) ticket.expiresAt = Math.min(ticket.expiresAt, now + 10_000);
    }
    this.tickets.set(sha256(token), { id, expiresAt });
    return { runnerId: id, poolId: this.policy.poolId, token, expiresAt };
  }

  authenticate(authorization?: string) {
    const token = /^Bearer ([a-f0-9]{64})$/i.exec(authorization ?? "")?.[1];
    const ticket = token && this.tickets.get(sha256(token));
    if (!ticket || ticket.expiresAt <= Date.now() || this.observedAt < Date.now() - 90_000 || this.observed.get(ticket.id)?.state !== "ready") return;
    return { role: "runner" as const, id: ticket.id, runnerId: ticket.id, poolId: this.policy.poolId, workspaces: [this.policy.workspaceId] };
  }

  registrationError(r: RunnerRegistration) {
    if (r.poolId !== this.policy.poolId || r.platform.os !== this.policy.platform.os ||
        r.platform.architecture !== this.policy.platform.architecture || r.runtimes.length !== 1 || r.runtimes[0] !== "docker" ||
        r.managedImages !== true || r.jobTransport !== "pull-v1" || r.securityProfiles.length !== 1 || r.securityProfiles[0] !== this.policy.trust) {
      return "worker does not match the managed Docker pool policy";
    }
  }

  unavailable(r: RunnerRegistration) {
    const error = this.registrationError(r);
    if (error) return error;
    if (this.draining.has(r.runnerId)) return "managed worker is draining";
    if (this.observedAt < Date.now() - 90_000 || this.observed.get(r.runnerId)?.state !== "ready" ||
        ![...this.tickets.values()].some(t => t.id === r.runnerId && t.expiresAt > Date.now())) return "managed worker enrollment unavailable";
    if (!(Date.parse(r.lastHeartbeat ?? "") > Date.now() - 45_000) || !this.state.online(r.runnerId)) return "managed worker heartbeat or job channel unavailable";
  }

  /** Caller serializes provider mutations. Re-observe after a lost response before attempting another scale operation. */
  reconcile(wanted = 0): Promise<void> {
    if (!Number.isInteger(wanted) || wanted < 0 || wanted > this.policy.maxWorkers) return Promise.reject(new Error("managed worker quota exceeded"));
    if (this.pending) return wanted ? this.pending.then(() => this.reconcile(wanted)) : this.pending;
    this.pending = this.sync(wanted).finally(() => { this.pending = undefined; });
    return this.pending;
  }
  private async sync(wanted: number) {
    const { desired, instances } = await this.driver.observe();
    const now = Date.now();
    if (!Number.isSafeInteger(desired) || desired < 0 || desired > this.policy.maxWorkers || instances.length > this.policy.maxWorkers ||
        instances.some(vm => !vm.vmId || !vm.id || !Number.isFinite(vm.createdAt)) ||
        new Set(instances.map(runnerId)).size !== instances.length) {
      this.observed.clear();
      throw new Error("invalid provider inventory or managed worker quota exceeded");
    }
    this.observed = new Map(instances.map(vm => [runnerId(vm), vm]));
    this.observedAt = now;
    for (const [key, t] of this.tickets) if (t.expiresAt <= now || this.observed.get(t.id)?.state !== "ready") this.tickets.delete(key);
    for (const id of this.draining) if (!this.observed.has(id)) this.draining.delete(id);
    for (const id of this.idle.keys()) if (!this.observed.has(id)) this.idle.delete(id);
    for (const id of this.disconnectedSince.keys()) if (!this.observed.has(id)) this.disconnectedSince.delete(id);
    const known = this.state.runners();
    const reap: string[] = [];
    for (const vm of instances) {
      const id = runnerId(vm), age = now - vm.createdAt;
      const registration = known.find(r => r.runnerId === id);
      const disconnected = !registration || !!this.unavailable(registration);
      const busy = this.state.busy(id);
      // A restarted controller has no tickets. Give even an old VM time to renew
      // its ticket and reestablish the pull channel before recycling it.
      if (!disconnected) this.disconnectedSince.delete(id);
      else if (!this.disconnectedSince.has(id)) this.disconnectedSince.set(id, now);
      if (busy || disconnected) this.idle.delete(id);
      else if (!this.idle.has(id)) this.idle.set(id, now);
      if (vm.state === "failed" || age >= this.policy.lifetimeMs || registration?.status === "draining" ||
          (disconnected && now - (this.disconnectedSince.get(id) ?? now) >= this.policy.startupMs) ||
          (!wanted && !disconnected && now - (this.idle.get(id) ?? now) >= this.policy.idleMs)) this.draining.add(id);
      if (this.draining.has(id) && !busy) reap.push(vm.id);
    }
    if (reap.length) {
      await this.driver.remove(reap);
      for (const vm of instances) if (reap.includes(vm.id)) this.observed.delete(runnerId(vm));
      return;
    }
    if (wanted > desired && wanted > instances.length) await this.driver.scale(wanted);
  }

  async ensureCapacity(workspaceId: string, requested?: string) {
    if (workspaceId !== this.policy.workspaceId) throw new Error("workspace is outside the managed pool");
    const deadline = Date.now() + this.policy.startupMs;
    while (Date.now() < deadline) {
      const busy = [...this.observed.keys()].filter(id => this.state.busy(id)).length;
      await this.reconcile(Math.min(this.policy.maxWorkers, busy + 1));
      const ready = this.state.runners().find(r => r.status === "ready" && !this.unavailable(r) &&
        !this.state.busy(r.runnerId) && (!requested || requested === r.runnerId));
      if (ready) {
        this.idle.set(ready.runnerId, Date.now());
        return ready.runnerId;
      }
      if (requested && !this.observed.has(requested)) throw new Error("requested managed worker is unavailable");
      await delay(5000);
    }
    throw new Error("timed out waiting for an enrolled managed Docker worker");
  }
}
