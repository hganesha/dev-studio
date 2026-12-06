import type { ManagedImage, Platform } from "../contracts/index.ts";

/** The build context is exactly one generated Dockerfile. The caller has already pinned its inputs. */
export interface BuildRequest {
  key: string;
  localTag?: string;
  recipe: string;
  recipeDigest: string;
  environmentDigest: string;
  platform: Platform;
}
export type BuildStatus<T = ManagedImage> =
  | { state: "pending" }
  | { state: "failed"; reason: string }
  | { state: "succeeded"; image: T };

export interface ImageBuilder<T = ManagedImage> {
  lookup(request: BuildRequest): Promise<T | undefined>;
  submit(request: BuildRequest): Promise<string>;
  status(id: string, request: BuildRequest): Promise<BuildStatus<T>>;
  cancel(id: string): Promise<void>;
}

export interface PoolInstance {
  /** Provider ID for deletion, and immutable VM ID for workload authentication. */
  id: string;
  vmId: string;
  createdAt: number;
  state: "starting" | "ready" | "failed";
}

export interface PoolDriver {
  observe(): Promise<{ desired: number; instances: PoolInstance[] }>;
  /** Scale out only. Scale-in always names a drained instance. */
  scale(capacity: number): Promise<void>;
  remove(instanceIds: string[]): Promise<void>;
  authenticate(proof: string, nonce: string): Promise<{ vmId: string; expiresAt: number } | undefined>;
}

export interface PoolPolicy {
  poolId: string;
  workspaceId: string;
  maxWorkers: number;
  idleMs: number;
  lifetimeMs: number;
  startupMs: number;
  platform: Platform;
  trust: "standard";
}
