# GCP pilot

Use one dedicated project and one zonal Linux amd64 pool per installation. The controller runs under its own attached GCE service account. The Terraform module expects an existing private subnet, HTTPS controller, hardened worker image, enabled APIs, budget alerts and egress to the controller, Google APIs, approved mirrors and registry. Block job access to instance metadata. The image must include Studio, Docker, cosign, the Docker credential helper for the regional registry, a pinned verification public key and the supplied systemd unit. Set DEVSTUDIO_PUBLIC_ORIGIN in /etc/devstudio/gcp.env to the same origin as the controller. No external worker IP or inbound job port is required.

Review a Terraform plan with project, region, zone, subnetwork, worker_image, controller_account (email) and controller_origin. Workers start at zero. Put the returned group, repository and two service accounts in the controller's private DEVSTUDIO_MANAGED_CONFIG JSON. For example, replace every placeholder and pin **all** generated FROM and service images.

```json
{
  "provider": "gcp",
  "policy": {"poolId":"gce","workspaceId":"pilot","maxWorkers":2,"idleMs":300000,"startupMs":600000,"lifetimeMs":3600000,"platform":{"os":"linux","architecture":"amd64"},"trust":"standard"},
  "build": {"project":"my-project","region":"us-central1","repository":"studio-pilot","buildAccount":"studio-pilot-builder@my-project.iam.gserviceaccount.com","builderImage":"<docker-builder>@sha256:<digest>","signingKey":"/run/secrets/cosign.key","publicKey":"/etc/devstudio/image.pub"},
  "pool": {"project":"my-project","zone":"us-central1-a","group":"studio-pilot","workerAccount":"studio-pilot-worker@my-project.iam.gserviceaccount.com"},
  "pins": {"<base-tag>":"<mirror>@sha256:<digest>"}
}
```

Configure the controller's Docker credential helper and noninteractive cosign signing identity. The builder needs sh, base64 and Docker plus access to the pinned mirrors. Cloud Build receives a generated recipe only. The controller checks the exact step, build identity, destination and digest before signing. Each worker proves its Google identity for a fresh challenge and must appear in the current group inventory. Check Cloud Build logs and the group's current action before retrying a stalled build or boot.

Set private_network to a VPC self-link with private service access to add private regional Cloud SQL, a versioned private bucket with a rotating Cloud KMS key, and an empty Secret Manager secret. Create its version and a dedicated database login outside Terraform. Follow the [storage bindings](../../docs/worker-enrollment.md) and [database cutover](../../docs/deployment-recovery.md) instructions. Use the Cloud SQL Auth Proxy on a local socket with a scoped client grant or verified TLS to the private endpoint. Give the worker no access to these resources.

Before pilot approval, test fresh and warm builds, registry authentication, denied metadata traffic, stale enrollment, worker loss, SSE reconnect, restore and teardown. Drain and stop the controller before deleting the group. Inventory registry images, snapshots, logs and bucket versions separately. Database and KMS destruction are intentionally protected. Review retention and key dependencies before decommissioning. Local tests cover request and identity contracts and Terraform validation only.
