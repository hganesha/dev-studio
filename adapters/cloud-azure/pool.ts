import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../packages/common/fsutil.ts";
import type { PoolDriver, PoolInstance } from "../../packages/managed-runtime/contracts.ts";

export interface VmssConfig {
  subscription: string;
  resourceGroup: string;
  scaleSet: string;
  imageVersion: string;
  caFile: string;
  region: string;
}
interface Instance {
  instanceId: string;
  vmId: string;
  timeCreated: string;
  provisioningState: string;
  latestModelApplied: boolean;
  storageProfile: { imageReference: { id: string } };
  instanceView: { statuses: { code: string }[] };
}

export class AzureScaleSet implements PoolDriver {
  constructor(private cfg: VmssConfig, private command = run) {
    if (!cfg.subscription || !cfg.scaleSet || !cfg.resourceGroup || !cfg.region || !cfg.caFile || !cfg.imageVersion?.startsWith("/subscriptions/")) {
      throw new Error("managed Azure pool requires scoped VMSS, image version and IMDS trust settings");
    }
  }
  private async vmss<T>(args: string[]): Promise<T> {
    const r = await this.command("az", ["vmss", ...args, "--subscription", this.cfg.subscription, "--resource-group", this.cfg.resourceGroup,
      "--name", this.cfg.scaleSet, "--only-show-errors", "--output", "json"], { timeoutMs: 120_000 });
    if (r.code) throw new Error("Azure scale set " + args[0] + " failed");
    return JSON.parse(r.stdout.trim() || "null");
  }
  async observe() {
    const [set, members] = await Promise.all([
      this.vmss<{ sku: { capacity: number }; location: string }>(["show"]),
      this.vmss<Instance[]>(["list-instances", "--expand", "instanceView"]),
    ]);
    if (set.location !== this.cfg.region) throw new Error("VMSS region mismatch");
    return { desired: set.sku.capacity, instances: members.map((vm): PoolInstance => {
      const online = vm.instanceView?.statuses.some(s => s.code === "PowerState/running");
      const expected = vm.storageProfile?.imageReference?.id?.toLowerCase() === this.cfg.imageVersion.toLowerCase();
      const state = vm.provisioningState === "Failed" ? "failed" :
        online && expected && vm.latestModelApplied && vm.provisioningState === "Succeeded" ? "ready" : "starting";
      return { id: vm.instanceId, vmId: vm.vmId, createdAt: Date.parse(vm.timeCreated), state };
    }) };
  }
  async scale(capacity: number) {
    await this.vmss(["scale", "--new-capacity", String(capacity), "--no-wait"]);
  }
  async remove(instanceIds: string[]) {
    if (!instanceIds.length) return;
    if (!instanceIds.every(id => /^\d+$/.test(id))) throw new Error("invalid VMSS instance ID");
    await this.vmss(["delete-instances", "--instance-ids", ...instanceIds]);
  }

  /** Validate the CMS chain, the actual signer SAN, and the signed VM and subscription.
   * The controller also requires current membership of the exact scale set and consumes each proof once. */
  async authenticate(proof: string, nonce: string) {
    if (!proof || proof.length > 24_000 || !/^[A-Za-z0-9+/]+=*$/.test(proof)) return;
    const dir = mkdtempSync(join(tmpdir(), "studio-imds-"));
    try {
      const signature = join(dir, "envelope.der"), signer = join(dir, "signer.pem");
      writeFileSync(signature, Buffer.from(proof, "base64"), { mode: 0o600 });
      const r = await this.command("openssl", ["cms", "-verify", "-binary", "-inform", "DER", "-in", signature,
        "-purpose", "any", "-CAfile", this.cfg.caFile, "-no-CApath", "-signer", signer], { timeoutMs: 5000 });
      if (r.code) return;
      const pem = readFileSync(signer, "utf8");
      if (pem.split("BEGIN CERTIFICATE").length !== 2) return;
      const cert = new X509Certificate(pem);
      if (!cert.checkHost("metadata.azure.com", { subject: "never", wildcards: false }) &&
          !cert.checkHost(this.cfg.region + ".metadata.azure.com", { subject: "never" })) return;
      const doc = JSON.parse(r.stdout);
      const expiresAt = Date.parse(doc.timeStamp?.expiresOn), issuedAt = Date.parse(doc.timeStamp?.createdOn);
      if (doc.nonce !== nonce || !doc.vmId || doc.subscriptionId?.toLowerCase() !== this.cfg.subscription.toLowerCase() ||
          !(issuedAt <= Date.now() && issuedAt > Date.now() - 60_000 && expiresAt > Date.now())) return;
      return { vmId: String(doc.vmId), expiresAt };
    } catch { return; }
    finally { rmSync(dir, { recursive: true, force: true }); }
  }
}
