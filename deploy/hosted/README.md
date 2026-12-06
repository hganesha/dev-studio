# Single-workspace hosted pilot

Run one Studio controller under a dedicated unprivileged Linux account with Git and Node.js 22, one separate enrolled Linux Docker worker, and an HTTPS reverse proxy. The controller stores Git mirrors, plans, private workspaces, evidence and encrypted secrets. The worker executes repository checks and harnesses. Desktop clients open the HTTPS origin in a browser or use a hosted profile. They can run the Studio CLI with the same URL plus /api.

For multiple organizations, use the [dedicated hosted installations](../tenants/README.md) profile.

## Install the controller

1. Mount an encrypted persistent volume at /var/lib/devstudio owned by devstudio with mode 0700. Use a new profile dedicated to hosted operation. Keep controller credentials outside it. Restrict inbound connectivity to the reverse proxy. The controller user needs Git, write access to the volume and a temporary directory.
2. Build a pinned checkout at /opt/devstudio with `npm ci` and `npm run build:web`. The runtime uses tsx. Give the service account read access to the resulting checkout. Install the supplied devstudio.service in /etc/systemd/system, adjusting the Node executable path if necessary.
3. Create /etc/devstudio with access limited to the service account and administrators. Provision an owner-readable 32-byte random key encoded as base64 at /etc/devstudio/secrets.key. Escrow this key separately from the volume and its backups. Write /etc/devstudio/identities.json using the shape below. Replace the example subjects with values from your issuer. Replace the runner token with a unique random 32-byte hex value and provision that same value through the worker's token file.
4. Register the callback URL `https://studio.example.org/auth/callback` with the organization's OIDC provider. Enable authorization code, PKCE S256, signed ID tokens and client_secret_basic. Write the client secret into /etc/devstudio/oidc.secret. Use an owner-only file for each credential.
5. Set STUDIO_DOMAIN in Caddy's service environment to the public hostname and install the supplied Caddyfile on the controller host. Configure DNS and certificate issuance for that hostname. Start Studio with `systemctl daemon-reload` followed by `systemctl enable --now devstudio`. Validate the Caddyfile with `caddy validate --config /etc/caddy/Caddyfile` before applying it. Restrict access to the upstream loopback socket. Preserve the public Origin header and stream event responses.
6. Enroll the worker on the separate worker host using the same runner ID as its credential. Run the daemon with `--jobs --runtime docker --id pilot-1 --pool pilot --api https://studio.example.org/api`. Only a runner credential assigned to that ID enables pull jobs. Check the runner's health and job channel in Studio before approval.

Example controller.env in /etc/devstudio

```ini
DEVSTUDIO_PUBLIC_ORIGIN=https://studio.example.org
DEVSTUDIO_OIDC_ISSUER=https://login.example.org/organization
DEVSTUDIO_OIDC_CLIENT_ID=dev-studio
DEVSTUDIO_OIDC_CLIENT_SECRET_FILE=/etc/devstudio/oidc.secret
```

Example identities.json

```json
[
  { "id": "admin", "role": "admin", "oidcSubject": "identity-provider-subject-1" },
  { "id": "reviewer", "role": "approver", "oidcSubject": "identity-provider-subject-2", "workspaces": ["default"], "projects": ["default"] },
  { "id": "worker", "role": "runner", "runnerId": "pilot-1", "token": "REPLACE-WITH-RANDOM-HEX" }
]
```

The service uses DEVSTUDIO_HOSTED=1. This requires an auth file and HTTPS public origin even on loopback. Static human tokens remain available for automation. OIDC is optional for deployments with static credentials only. Restart the controller after changing grants or revoking a static credential. Browser and CLI sessions end on sign-out, controller restart or ID token expiry, with an eight-hour maximum. To revoke a person's access, remove that grant and restart the controller. Recheck the subject mapping before changing issuers.

## Verify a pilot

Open the public URL, sign in, and connect the GitHub App from Settings → Connections. Supply its webhook secret and configure the App to send signed JSON to /api/github/webhooks. Import an installed repository from Work. Pick a single-step task or a configured model API planning route. Local harness planning, Python repository analysis and local paths are disabled. In Run settings select an enrolled worker and a network policy compatible with the harness. Approval pins the live worker platform. Inspect the verified change and choose GitHub draft pull request explicitly in Run settings. The default delivery is a patch. The hosted publisher accepts active App bindings exclusively.

For the CLI, set DEVSTUDIO_API to the public origin plus /api. Run `npm run cli -- login`, open the displayed link and enter the one-time code within 60 seconds. The CLI stores its origin-specific session in ~/.devstudio/sessions. Check `npm run cli -- startup` and `npm run cli -- repos`. Use `npm run cli -- logout` to revoke that session. A DEVSTUDIO_TOKEN environment override takes precedence.

## Offline backup and recovery

These commands snapshot the profile. For PostgreSQL, also take a [coordinated database dump](../../docs/deployment-recovery.md) while the service remains stopped. Keep DEVSTUDIO_POSTGRES_FILE configured for both commands. Restore the database first. The volume restore checks its installation ID and logical digest before making the directory visible. Drain jobs and publication, stop Studio and verify the service is inactive. As the service account, set DEVSTUDIO_DATA and DEVSTUDIO_SECRETS_KEY_FILE as in the unit. For a pinned cloud key use DEVSTUDIO_CLOUD_STORE_FILE with access to the same secret versions. Keep the key and all credential files separate from the profile and backup. Point the backup command at a new directory on protected storage.

```sh
node --import tsx scripts/hosted-backup.ts backup /mnt/protected/snapshot-1
```

The command acquires the profile lock, checks credential decryption and copies the profile, including Git refs, snapshots, ledger, prompts, objects and artifacts. It records file count and a SHA-256 digest. Store the snapshot and manifest together on trusted encrypted storage. Protect and version the identity file, TLS settings, OIDC credentials and encryption key separately.

On a fresh host install the same application revision, mount the encrypted volume at the same absolute path, and recover the matching credentials. Leave the data directory absent. Run the following as the service account.

```sh
node --import tsx scripts/hosted-backup.ts restore /mnt/protected/snapshot-1
```

Restore verifies the digest and decrypts the secret entries before publishing the restored directory. Restart Studio with the previous controller stopped, reconnect the worker and compare the ledger cursor, artifact digests and Git heads. Check each interrupted job and delivery before resuming publication.

## Local qualification

`node --import tsx --test tests/hosted-sign-in.test.ts tests/hosted-pilot.test.ts tests/control-plane-access.test.ts tests/github-app.test.ts tests/github-webhooks.test.ts` covers the signed OIDC flow, role and workspace boundaries, hosted placement, App lifecycle and an offline backup drill. Set DEVSTUDIO_TEST_DOCKER=1 to include a separate authenticated runner process and real Docker execution against fixture GitHub. Live IdP, public TLS, private GitHub and cross-machine recovery still require a pilot.

## Health and alerts

Install the devstudio-health service and timer alongside the controller. Configure /etc/devstudio/monitor.env with DEVSTUDIO_PUBLIC_ORIGIN, DEVSTUDIO_DATA (the canonical profile path), STUDIO_PROBE_TOKEN_FILE (a private file containing a dedicated viewer token) and STUDIO_BACKUP_MANIFEST (the latest completed snapshot's manifest.json). Give the monitor read access to the manifest. Defaults alert below 5 GiB free or above 26 hours since the last snapshot. Override with STUDIO_MIN_FREE_BYTES and STUDIO_MAX_BACKUP_HOURS.

Run the service once, then enable and start devstudio-health.timer. Forward critical journal events or failed units to the deployment's alert receiver. A check exits 2 if the authenticated UI is unavailable, anonymous access behaves unexpectedly, the controller offers local execution, or the disk or backup check fails. Alert independently on absent samples, database ownership failures and pool reconciliation errors. Rehearse a restore even when the backup age is healthy.
