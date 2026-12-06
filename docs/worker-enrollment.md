# Enroll a Linux Docker worker

The controller serves Studio over HTTPS. Each worker makes outbound requests and runs Git, Docker and the chosen coding harness. The controller owns GitHub publication. Give each machine its own runner ID and random bearer token. Keep the token out of shell arguments and checkouts.

## Start the worker

1. Put the controller behind TLS, set `DEVSTUDIO_PUBLIC_ORIGIN` to its HTTPS origin and add a runner to `DEVSTUDIO_AUTH_FILE`. The example uses an illustrative token placeholder. Generate a unique value such as 32 random bytes encoded as hex. Restart the controller to pick up auth-file changes.
2. On a dedicated Linux host with systemd, Docker Engine, Git and Node 20 or newer, install an immutable Studio checkout matching the controller at `/opt/dev-studio`. Run `npm ci` there. The service user needs read access to that checkout and the Node installation. Docker group membership gives the service administrative control of the worker host.
3. Transfer only this runner's token to a private mode 0600 file on that host. Run the installer below. It creates a service account, installs a private token file and starts the outbound daemon. Review `journalctl -u devstudio-runner` and confirm a ready Linux Docker worker in Studio.

```json
{
  "id": "builder-07", "role": "runner", "runnerId": "builder-07", "poolId": "build-farm",
  "workspaces": ["default"], "projects": ["default"], "token": "<replace-with-64-random-hex-characters>"
}
```

```sh
sudo /opt/dev-studio/deploy/worker/install.sh https://studio.example.com builder-07 build-farm /run/private/runner.token /opt/dev-studio
```

The controller rejects registration into a different assigned pool. The default workspace grant is `default`. Optional project grants narrow access further. The runner API permits assigned jobs and their tool and object requests. A worker may access all source and history it receives, so enroll only trusted machines in each workspace.

The service reads `/etc/devstudio/runner.token` on every request. Rotate by atomically replacing that file, preserving ownership by `devstudio-runner` and mode 0600, and rotating the matching controller credential. To revoke, remove the credential from the controller configuration, restart the controller, and stop the machine’s service with `systemctl disable --now devstudio-runner`.

## Dispatch and recovery

Select **Run settings → Runner** before approving. Studio shows the worker, pool, OS, architecture and planned repository revisions. A provision job includes the pinned Git commit and reachable history, shared read-only members and any checkpoint diff. A model-backed run can also send task context and the approved launch brief. Commands receive only the check secrets configured for that worker.

Workers supporting job version 5 use expiring workspace objects for bundles above 16 MiB and patches above 8 MiB. Older workers keep the inline limits. Version 5 accepts a source bundle up to 256 MiB and a patch up to 32 MiB. Transfers use 512 KiB chunks. A job grants access only to its assigned input slots or output upload. The controller checks runner, epoch, claimed job, workspace and expiry. Both ends verify size and SHA-256. Temporary objects expire after an hour. Run the administrator's `POST /api/gc` to remove expired bytes.

The controller requests a checkpoint every minute during remote editing. A lost job channel expires after 45 seconds. Studio fences the running attempt and retains its most recent complete checkpoint. Reconnect the assigned worker, check that it is ready and choose **Resume**. Changes after the last saved checkpoint can be lost.

## Archive and restore

The offline operator can archive a trusted checkout's HEAD and its reachable history together with explicitly selected Studio artifact URIs. Choose a checkout and evidence belonging to the named workspace. The administrator running the command has filesystem access to the full profile. Set `DEVSTUDIO_DATA` to the profile root and optionally set `DEVSTUDIO_ARCHIVE_DAYS` (default 30). Back up both the manifest and the profile's `objects` directory. Protect the backup with the same encryption and access controls as the source.

```sh
node --import tsx scripts/workspace-archive.ts create default /secure/archive.json /work/verified-checkout
node --import tsx scripts/workspace-archive.ts restore default /secure/archive.json /work/fresh-restore
```

Pass artifact URIs after the checkout to include evidence. Restore checks each digest and the pinned Git head, runs Git fsck, then exposes a fresh directory containing `repo` and `artifacts`. The full hosted backup also needs the controller's operational state and secret key.

## Local verification

```sh
node --import tsx --test tests/runner-objects.test.ts tests/remote-transport.test.ts
DEVSTUDIO_TEST_DOCKER=1 node --import tsx --test tests/runner-objects.test.ts
```

The Docker lane needs OpenSSL with `-addext` and a cached `node:22-bookworm-slim` image. It generates a temporary certificate and synthetic credentials and uses a separate daemon over loopback TLS.
