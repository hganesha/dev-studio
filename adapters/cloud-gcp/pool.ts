import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { PoolDriver, PoolInstance } from "../../packages/managed-runtime/contracts.ts";
import { accountEmail, audience, googleRequest, projectId } from "./google.ts";

export interface GceConfig {
  project: string;
  zone: string;
  group: string;
  workerAccount: string;
}

interface Member { instance: string; id?: string; instanceStatus?: string; currentAction?: string }
interface Instance { id: string; creationTimestamp: string; serviceAccounts?: { email: string }[] }

export class GcePool implements PoolDriver {
  private readonly base: string;
  private readonly group: string;
  constructor(private config: GceConfig, private origin: string, private request = googleRequest(),
    private keys: JWTVerifyGetKey = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"))) {
    if (!projectId.test(config.project) || !/^[a-z]+-[a-z]+[0-9]+-[a-z]$/.test(config.zone) ||
        !/^[a-z][a-z0-9-]{0,62}$/.test(config.group) || !accountEmail.test(config.workerAccount) ||
        !origin.startsWith("https://") || new URL(origin).origin !== origin) throw Error("Invalid GCE pool configuration");
    this.base = `https://compute.googleapis.com/compute/v1/projects/${config.project}/zones/${config.zone}`;
    this.group = this.base + "/instanceGroupManagers/" + config.group;
  }

  async observe() {
    const { targetSize } = await this.request<{ targetSize: number }>(this.group);
    const members = await this.request<{ managedInstances?: Member[]; nextPageToken?: string }>(this.group + "/listManagedInstances", {});
    if (members.nextPageToken) throw Error("Incomplete managed instance inventory");
    const instances: PoolInstance[] = [];
    for (const member of members.managedInstances ?? []) {
      if (!member.id) continue; // GCE can report a queued resize before it assigns an instance ID.
      const name = member.instance.split("/").at(-1)!;
      if (!/^[a-z][a-z0-9-]{0,62}$/.test(name)) throw Error("Invalid GCE instance name");
      const vm = await this.request<Instance>(this.base + "/instances/" + name);
      if (vm.id !== member.id || !vm.serviceAccounts?.some(a => a.email === this.config.workerAccount)) {
        throw Error("GCE instance changed during observation or belongs to a different service account");
      }
      const ready = member.instanceStatus === "RUNNING" && member.currentAction === "NONE";
      instances.push({ id: name, vmId: vm.id, createdAt: Date.parse(vm.creationTimestamp),
        state: ready ? "ready" : member.instanceStatus === "TERMINATED" ? "failed" : "starting" });
    }
    return { desired: targetSize, instances };
  }

  async scale(capacity: number) {
    const { targetSize } = await this.request<{ targetSize: number }>(this.group);
    if (Number.isSafeInteger(capacity) && capacity > targetSize) await this.request(this.group + "/resize?size=" + capacity, {});
  }
  async remove(ids: string[]) {
    if (!ids.length) return;
    if (!ids.every(id => /^[a-z][a-z0-9-]{0,62}$/.test(id))) throw Error("Invalid GCE instance name");
    await this.request(this.group + "/deleteInstances", { instances: ids.map(id => "zones/" + this.config.zone + "/instances/" + id) });
  }

  async authenticate(proof: string, nonce: string) {
    try {
      const { payload } = await jwtVerify(proof, this.keys, {
        algorithms: ["RS256"], issuer: "https://accounts.google.com", audience: audience(this.origin, nonce),
        requiredClaims: ["exp", "iat"], maxTokenAge: 90,
      });
      const google = payload.google as { compute_engine?: { project_id: string; zone: string; instance_id: string } };
      const vm = google?.compute_engine;
      if (!vm || vm.project_id !== this.config.project || vm.zone !== this.config.zone ||
          payload.email !== this.config.workerAccount || payload.email_verified !== true || !/^\d+$/.test(vm.instance_id)) return;
      return { vmId: vm.instance_id, expiresAt: payload.exp! * 1000 };
    } catch { return; }
  }
}
