import { run } from "../../packages/common/fsutil.ts";
import type { PoolDriver, PoolInstance } from "../../packages/managed-runtime/contracts.ts";
import { verifyAwsProof } from "./identity.ts";

export interface AsgConfig {
  region: string;
  account: string;
  group: string;
  role: string;
  imageId: string;
}
interface Member { InstanceId: string; LifecycleState: string; HealthStatus: string }
interface Machine { InstanceId: string; LaunchTime: string; ImageId: string; State: { Name: string }; MetadataOptions: { HttpTokens: string; HttpPutResponseHopLimit: number } }

export class AutoScalingPool implements PoolDriver {
  constructor(private cfg: AsgConfig, private command = run) {
    if (!cfg.group || !/^ami-[a-f0-9]+$/.test(cfg.imageId) || !cfg.region || !cfg.role || !/^\d{12}$/.test(cfg.account)) {
      throw new Error("invalid EC2 pool settings");
    }
  }
  private async aws<T>(args: string[]): Promise<T> {
    const r = await this.command("aws", [...args, "--region", this.cfg.region, "--output", "json", "--no-cli-pager"], { timeoutMs: 90_000 });
    if (r.code) throw new Error("worker pool operation failed: " + args[1]);
    return JSON.parse(r.stdout.trim() || "null");
  }
  async observe() {
    const { AutoScalingGroups: groups } = await this.aws<{ AutoScalingGroups: {
      AutoScalingGroupARN: string; DesiredCapacity: number; Instances: Member[] }[] }>([
      "autoscaling", "describe-auto-scaling-groups", "--auto-scaling-group-names", this.cfg.group]);
    const group = groups[0];
    if (groups.length !== 1 || group.AutoScalingGroupARN.split(":")[4] !== this.cfg.account) throw new Error("unexpected EC2 account or worker group");
    const members = group.Instances.filter(i => !i.LifecycleState.startsWith("Terminating"));
    if (!members.length) return { desired: group.DesiredCapacity, instances: [] };
    const result = await this.aws<{ Reservations: { Instances: Machine[] }[] }>([
      "ec2", "describe-instances", "--instance-ids", ...members.map(m => m.InstanceId)]);
    const machines = result.Reservations.flatMap(r => r.Instances);
    return { desired: group.DesiredCapacity, instances: members.map((member): PoolInstance => {
      const id = member.InstanceId;
      const vm = machines.find(i => i.InstanceId === id);
      if (!vm) throw new Error("missing EC2 instance observation");
      const trusted = vm.ImageId === this.cfg.imageId && vm.MetadataOptions?.HttpTokens === "required" && vm.MetadataOptions.HttpPutResponseHopLimit === 1;
      const ready = member.LifecycleState === "InService" && vm.State.Name === "running";
      return { id, vmId: id, createdAt: Date.parse(vm.LaunchTime),
        state: !trusted || member.HealthStatus !== "Healthy" ? "failed" : ready ? "ready" : "starting" };
    }) };
  }
  async scale(capacity: number) {
    await this.aws(["autoscaling", "set-desired-capacity", "--auto-scaling-group-name", this.cfg.group, "--desired-capacity", String(capacity)]);
  }
  async remove(ids: string[]) {
    for (const id of ids) {
      if (!/^i-[0-9a-f]{8,17}$/.test(id)) throw new Error("invalid instance ID");
      await this.aws(["autoscaling", "terminate-instance-in-auto-scaling-group", "--instance-id", id, "--should-decrement-desired-capacity"]);
    }
  }
  authenticate(proof: string, nonce: string) { return verifyAwsProof(this.cfg, proof, nonce); }
}
