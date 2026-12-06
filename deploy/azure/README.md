# Managed Azure pilot

Use the hosted controller and its persistent encrypted disk, HTTPS ingress and backup procedure. Keep the controller, Key Vault signing key, backup storage and Log Analytics workspace outside the disposable worker group. This pilot assumes one controller writer and one trusted workspace. A worker runs Linux Docker with standard isolation. A VMSS instance does not qualify for dedicated workloads.

## Provisioning

1. Prepare a private worker subnet with routes to the controller, Azure services, approved dependencies and model endpoints. For private build mirrors supply a separate ACR Tasks agent pool subnet. Confirm agent pool and VM size availability in the target region. Set an Azure Cost Management budget and alerts on a dedicated pilot resource group. Limit maximum workers, lifetime and allowed SKU in the operating policy and subscription quotas.
2. Bake an immutable Linux Compute Gallery image with Docker, Node, Git, Azure CLI, Cosign 2, the production Studio checkout and installed dependencies under `/opt/dev-studio`, the public verification key in `/etc/devstudio/image.pub` and the supplied service unit. Create the `studio` account and the `docker` group. Block access to the metadata endpoint from every job network. Only the host daemon needs IMDS. Mount ephemeral workspaces on storage removed with the VM.
3. Compile `main.bicep` with Bicep. Supply the worker image version resource ID, subnet ID, SSH public key, admin username, private controller HTTPS origin, unique registry name, Log Analytics workspace ID and distinct managed identity principal IDs for the controller scaler and image builder. Review a group-level what-if before deployment. The template creates a zero-capacity uniform VMSS, an ACR registry and diagnostics. The optional private build agent pool starts with one billed agent. Worker pull access is separate from build and scaling access.
4. On the controller, log in the provisioning managed identity to the default Azure CLI profile. Use a second private `AZURE_CONFIG_DIR` for a user-assigned build identity. Configure registry authentication for Cosign with a Docker credential helper and give the signing process access to a dedicated signing key. Keep private key material and CLI credentials outside Studio data and VM images. The builder queues only the generated Dockerfile. Map each base and service tag to a platform-specific manifest in an approved mirror.
5. Set `DEVSTUDIO_MANAGED_CONFIG` to the controller's JSON file, `DEVSTUDIO_HOSTED=1`, `DEVSTUDIO_AUTH_FILE` and `DEVSTUDIO_PUBLIC_ORIGIN`. The config below uses illustrative identifiers. Replace every value with the pilot's actual resources, including the image digest. Install the IMDS signing chain on the controller and point `caFile` at a PEM trust bundle with the necessary intermediates. The region must match the scale set.

```json
{
  "provider": "azure",
  "policy": {
    "poolId": "builders", "workspaceId": "default", "maxWorkers": 2,
    "idleMs": 600000, "startupMs": 900000, "lifetimeMs": 7200000,
    "trust": "standard", "platform": { "os": "linux", "architecture": "amd64" }
  },
  "build": {
    "registry": "pilotregistry", "repository": "studio/env",
    "builderConfigDir": "/var/lib/studio-builder/.azure",
    "publicKey": "/etc/devstudio/image.pub", "signingKey": "/run/secrets/image.key"
  },
  "pool": {
    "subscription": "subscription-uuid", "resourceGroup": "pilot-workers",
    "region": "eastus", "scaleSet": "studio-workers",
    "imageVersion": "/subscriptions/.../versions/1.0.0",
    "caFile": "/etc/devstudio/imds-trust.pem"
  },
  "pins": {
    "ubuntu:22.04": "pilotregistry.azurecr.io/mirror/ubuntu@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }
}
```

For a dedicated build subnet add `"agentPool": "privatebuild"` under `build`. Refresh ACR logins before expiry for long-lived workers. Keep cloud-init settings free of tokens. At startup the worker exchanges a signed, nonce-bound IMDS document for a private ticket valid for up to ten minutes, bounded by proof expiry. The worker renews halfway through the remaining validity period or after two minutes, whichever comes first. A current scale-set record, pinned image, fresh heartbeat, expected worker identity and active pull channel are all required. A job that loses its approved worker needs fresh approval for a replacement.

## Qualification and recovery

Run `node --import tsx --test tests/managed-runtime.test.ts tests/openapi.test.ts` locally. Use `DEVSTUDIO_TEST_DOCKER=1` with `tests/docker-services.test.ts` for real local Docker verification. Provider tests use command doubles.

For an authorized live pilot, import a private repository through the GitHub App. Approve a Docker plan from zero capacity and inspect the resulting runner, environment lock, recipe digest, build run ID and registry manifest in the execution evidence. Verify the result against the independently recreated tree. Repeat on warm capacity and record wait time and build duration from the image event. Exercise worker loss, cancellation, denied credentials, an unsigned image, an expired enrollment and publication retry. Compare the single draft's head with the verified commit. Test restore of controller data, keys and App bindings before accepting writes again.

The controller journals submitted run IDs in `managed-builds`. A lost status reply resumes that run. An ambiguous submission is reported for operator reconciliation in ACR run history. Signed cache entries are verified before reuse. A failed signature or digest comparison blocks dispatch. Replace invalid registry content through a reviewed rebuild. Application records keep Docker image IDs separate from OCI manifest references.

Before teardown stop new approvals, drain work and stop the hosted controller's pool reconciler. Confirm no leases or ACR runs remain. Export logs, evidence and the hosted backup. Remove only the dedicated pilot group after verifying its resource inventory and ownership. Verify zero VMSS instances and no surviving managed disks, worker NICs, private build agents or stale external role assignments. Preserve the external backup and restoration keys. Cloud qualification requires observations from a real deployment.

## Durable services and recovery

Deploy `durable.bicep` separately in a protected recovery group. Supply a subnet delegated to PostgreSQL Flexible Server, a separate private endpoint subnet, and private DNS zones linked to the controller network for PostgreSQL (ending in `.postgres.database.azure.com`), `privatelink.blob.core.windows.net` and `privatelink.vaultcore.azure.net`. Supply the administrator password via secure deployment parameters. Confirm zone-redundant storage and the configured database SKU are supported. Restrict network access to the controller and recovery operators.

The template provisions a private PostgreSQL 16 server and database, a versioned private Blob container and a purge-protected Key Vault. The controller principal can read vault secrets and manage blobs in the designated container. Use a vault dedicated to this profile. An authorized operator must store a canonical base64 encoding of 32 random bytes as a secret, escrow it independently and pin the version. Keep both configuration files readable only by the controller. Set `DEVSTUDIO_CLOUD_STORE_FILE` to a JSON file such as the following, using the actual output of `defaultWorkspace` and the vault secret identifiers.

```json
{
  "workspaces": { "default": { "provider": "azure", "account": "pilotstorage", "bucket": "studio-default" } },
  "key": { "provider": "azure", "vault": "pilotvault", "name": "profile-key", "version": "0123456789abcdef0123456789abcdef" }
}
```

Create a database application role with schema creation and table privileges in `studio`. Set `DEVSTUDIO_POSTGRES_FILE` to its node-postgres connection JSON using `postgresHost`, `database`, the application credentials and verified TLS (`"ssl": true` with a trusted server chain). Keep the controller stopped, back up `DEVSTUDIO_DATA`, then run `node --import tsx scripts/deployment-db.ts import` followed by `node --import tsx scripts/deployment-db.ts verify`. Compare the reported digests and counts before enabling writes. Keep backing up the profile volume, including build journals, configuration and GitHub App bindings. Verify a point-in-time database restore, matching Blob versions, pinned vault secret and profile backup together on an isolated controller before accepting the recovery procedure.
