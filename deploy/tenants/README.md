# Dedicated hosted installations

Each organization gets its own Linux service account and hosted controller process, HTTPS hostname, encrypted volume, external key, GitHub App installation and Linux Docker worker fleet. Several organizations can use the same read-only release and Caddy installation. Only the offline operator reads the fleet manifest. A tenant process has no administrative API for selecting or operating another tenant.

Use this profile with the file-backed single-writer store. A controller has one execution budget covering every workspace and project, including pending reservations and retries. Setting it to zero drains admission. CPU, process and memory ceilings in the systemd unit apply per controller. Enforce disk quotas on the individual volumes. Size each separate worker fleet to bound build resources and provider spend.

The trust boundary includes the Linux kernel, host administrators, Caddy, DNS, the release and backup administrators. Keep workers off the controller host. Never reuse a Docker daemon, worker disk, registry credentials, runner tokens, build or artifact cache, or model credentials between organizations. This profile has no shared PostgreSQL schema, cloud autoscaler or shared build service. It clears inherited cloud, database and developer credential settings before loading the controller. Give each organization a separate VM if it requires isolation from the host operator.

## Install

1. Build a pinned release under /opt/devstudio with Node.js 22, Git, `npm ci` and `npm run build:web`. Keep the checkout and its dependencies administrator-owned and read-only. Install the provided template as /etc/systemd/system/devstudio-tenant@.service. The template assumes /usr/bin/node.
2. Copy manifest.example.json to a private operator-owned path. Assign a stable, lowercase tenant ID, a distinct DNS hostname, an unused loopback port and an execution limit. Use the tenant's dedicated github.com App ID, installation ID and lowercase organization login. A change to the host, tenant ID or GitHub binding requires a managed migration because the profile is sealed to those values.
3. For each ID create a distinct non-login account and group named ds-ID. Create /etc/devstudio-tenants/ID and /var/lib/devstudio-tenants/ID with that account as owner and mode 0700. These paths must be canonical directories. Keep the two parent directories administrator-owned. Mount private encrypted storage for the state directory. Install a separately protected backup volume at its backups subdirectory with the same ownership and permissions.
4. In the configuration directory install identities.json and secrets.key, each owned by the service account with mode 0600. Set the key to a fresh 32-byte random value encoded as standard base64. Escrow it separately. For OIDC, add oidc.secret under the same permissions, register the exact HTTPS origin plus /auth/callback and use the [hosted sign-in settings](../hosted/README.md). A static-only deployment omits the oidc field. Replace the following example values before rendering.

```json
[
  { "id": "operator", "role": "admin", "oidcSubject": "directory-subject" },
  { "id": "builder", "role": "runner", "poolId": "alpha", "runnerId": "alpha-01", "token": "REPLACE-WITH-UNIQUE-RANDOM-32-BYTE-HEX" }
]
```

For a static-only administrator replace oidcSubject with token and a separate random credential. The worker identity requires the tenant ID as poolId and that ID followed by a hyphen as the prefix of runnerId. The renderer rejects duplicate hosts, ports, service accounts, keys, tokens, worker IDs, OIDC grants, GitHub Apps, installations and organizations.

## Validate and start

Run the renderer as the trusted fleet administrator from the release checkout. Do not redirect it onto the active proxy file.

```sh
node --import tsx scripts/tenant-installations.ts render /root/tenants.json /etc/devstudio-tenants /var/lib/devstudio-tenants > /root/Caddyfile.next
caddy validate --adapter caddyfile --config /root/Caddyfile.next
```

After both commands succeed, review the exact host-to-loopback mappings, install the validated file as the Caddy configuration and reload Caddy. Run `systemctl daemon-reload` and `systemctl enable --now devstudio-tenant@alpha` for each ID. Require TLS at ingress and restrict the upstream ports to the trusted host. The controller rejects a different Host or forwarded host before processing even a webhook. Requests with an explicit X-DevStudio-Tenant header to the controller are rejected.

On alpha's dedicated worker host, install the [worker service](../worker/install.sh) with controller origin https://alpha.studio.example.org, runner ID alpha-01, pool alpha and the matching private token file. Repeat on separate hosts for other organizations. Configure the App connection from Studio, including a unique webhook secret. Only the configured github.com application, installation and owner can be used. Set the webhook destination to the matching HTTPS origin plus /api/github/webhooks.

## Revoke, recover and retire

- To revoke access, remove or rotate the human or runner grant in identities.json. Re-render the complete fleet and restart the affected service. Existing sessions end with that process. Digest checks prevent startup with unvalidated credential changes. For emergency revocation block its proxy site and stop the service first. Revoke provider-side access separately. Check the old token fails and another tenant's startup instance ID stays unchanged.
- Drain work and publication, stop the affected service and run the commands below as that service account from the release checkout. Use a new snapshot name. Restore requires the same absolute state path, application revision and matching escrowed key. Move the old data directory to protected offline storage first. Retain current identity configuration outside the backup so restoration cannot reinstate revoked credentials.

```sh
node --import tsx scripts/tenant-installations.ts backup /etc/devstudio-tenants/alpha/controller.json checkpoint_01
node --import tsx scripts/tenant-installations.ts restore /etc/devstudio-tenants/alpha/controller.json checkpoint_01
```

The tenant wrapper checks a keyed profile marker and signs the backup manifest. Restore checks both before importing data. The [offline recovery procedure](../hosted/README.md) checks file digests and secret decryption. Restart the service, verify repository heads, ledger and artifacts, and re-enroll workers. Audit external publications before resuming them.

- To retire a tenant, stop and disable its unit, remove its Caddy site and DNS entry, revoke worker and upstream credentials, then remove the entry from the fleet manifest and re-render. Rendering alone never stops an existing process. Destroy the tenant's volumes and escrowed keys only after its retention obligations have been met.

## Local verification

Run `node --import tsx --test tests/tenant-installations.test.ts`. The suite runs two loopback controllers, checks denied cross-tenant reads, writes and worker operations, validates queue epochs, quota admission, GitHub fixture restrictions, secret and cache isolation, rotates grants, and restores one installation while the other serves requests. Tests use the same local OS account and exercise the underlying renderer without provisioning system accounts. Linux ownership and service hardening, actual Caddy routing and certificates, live OIDC, GitHub App installation and dedicated remote fleets still need an operator acceptance run.
