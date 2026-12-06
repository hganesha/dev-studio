import { digestOf } from "../../packages/common/canonical.ts";
import { SERVICE_RESERVATION, serviceEnvironmentPrefix, type ResourceBinding, type RuntimeService } from "../../packages/contracts/index.ts";

export const pinnedImage = /^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?\/[a-z0-9][a-z0-9._/-]*@sha256:[a-f0-9]{64}$/;
export const restricted = { privileged: false, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } };

/** Only a service image and recipe pinned by the operator may share a pod's loopback network. */
export function sidecars(approved: RuntimeService[] = [], requested: RuntimeService[] = [], locked: Record<string, string> = {}) {
  if (!Array.isArray(approved) || approved.length > 4 || digestOf(approved) !== digestOf(requested) ||
      Object.keys(locked).length !== approved.length) throw new Error("Unsupported Kubernetes service configuration");
  const env: Record<string, string> = {}, images: Record<string, string> = {};
  const bindings: ResourceBinding[] = [];
  const ports = new Set<number>();
  const containers = approved.map((recipe, index) => {
    const id = recipe.componentId;
    if (typeof id !== "string" || !/^[a-z][a-z0-9.-]{0,62}$/.test(id) ||
        !pinnedImage.test(recipe.image) || !Object.hasOwn(locked, id) || locked[id] !== recipe.image ||
        !Number.isInteger(recipe.port) || recipe.port < 1024 || recipe.port > 65535 || ports.has(recipe.port) ||
        !recipe.healthcheck || typeof recipe.healthcheck !== "string" || recipe.passwordEnv !== undefined ||
        recipe.command && (!Array.isArray(recipe.command) || recipe.command.some(arg => typeof arg !== "string"))) {
      throw new Error("Unsupported Kubernetes service recipe or image lock");
    }
    const prefix = serviceEnvironmentPrefix(id);
    if (!/^DEVSTUDIO_[A-Z][A-Z0-9_]*$/.test(prefix) || env[prefix + "_HOST"]) throw new Error("Invalid or duplicate service prefix");
    ports.add(recipe.port);
    const variables = Object.entries(recipe.env ?? {}).map(([name, value]) => {
      if (![recipe.userEnv, recipe.databaseEnv].includes(name) || !/^[A-Z][A-Z0-9_]{0,63}$/.test(name) ||
          /SECRET|PASSWORD|TOKEN|CREDENTIAL|KEY/.test(name) || typeof value !== "string" || !/^[a-zA-Z0-9_.-]{1,63}$/.test(value)) {
        throw new Error("Kubernetes services accept only non-secret database and user names");
      }
      env[prefix + (name === recipe.userEnv ? "_USER" : "_DATABASE")] = value;
      return { name, value };
    });
    env[prefix + "_HOST"] = "127.0.0.1";
    env[prefix + "_PORT"] = String(recipe.port);
    images[id] = recipe.image;
    bindings.push({ kind: "service", name: id, endpoint: "127.0.0.1:" + recipe.port, isolation: "per-attempt" });
    const limits = { cpu: SERVICE_RESERVATION.cpu * 1000 + "m", memory: SERVICE_RESERVATION.memoryGB * 1024 + "Mi", "ephemeral-storage": "1Gi" };
    const name = "svc-" + index;
    return {
      name, image: recipe.image, imagePullPolicy: "Always", args: recipe.command, env: variables,
      securityContext: restricted, resources: { requests: limits, limits },
      volumeMounts: [{ name, mountPath: "/tmp" }],
      readinessProbe: { exec: { command: ["sh", "-ceu", recipe.healthcheck] }, periodSeconds: 2, timeoutSeconds: 2, failureThreshold: 20 },
    };
  });
  return { containers, env, images, bindings };
}

export type Sidecars = ReturnType<typeof sidecars>;

export function checkSidecars(services: Sidecars, actual: any[], statuses: any[]) {
  return services.containers.every(expected => {
    const c = actual.find(container => container.name === expected.name);
    const status = statuses.find(entry => entry.name === expected.name);
    const digest = expected.image.split("@")[1];
    return c && c.image === expected.image && status?.ready && !status.restartCount &&
      (status.imageID === digest || status.imageID?.endsWith("@" + digest)) &&
      !c.command?.length && digestOf(c.args ?? []) === digestOf(expected.args ?? []) &&
      !c.envFrom?.length && digestOf(c.env ?? []) === digestOf(expected.env) &&
      digestOf(c.readinessProbe?.exec?.command) === digestOf(expected.readinessProbe.exec.command) &&
      c.volumeMounts?.length === 1 && c.volumeMounts[0].name === expected.name && c.volumeMounts[0].mountPath === "/tmp" &&
      !c.securityContext?.privileged && c.securityContext?.allowPrivilegeEscalation === false && c.securityContext.readOnlyRootFilesystem &&
      c.securityContext.capabilities?.drop?.includes("ALL") && !c.securityContext.capabilities.add?.length &&
      Object.entries(expected.resources.limits).every(([key, value]) => c.resources?.limits?.[key] === value);
  });
}
