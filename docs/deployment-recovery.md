# PostgreSQL controller ownership and recovery

Use one PostgreSQL database per Studio installation and one writable controller. A second controller can wait for ownership. Controllers share a protected persistent profile at the **same absolute path**, including repository mirrors, checkout metadata, artifacts and the encrypted secret store. Use a volume that enforces cross-host file locks and atomic rename. Keep the wrapping key, identity configuration and database credentials outside that volume. Use the same key and identity configuration on each host.

## Move an existing installation

1. Drain work, stop every controller and take a recoverable snapshot of the profile and its key. Use a copy for rehearsal. Keep the profile paths stable.
2. Create an empty database and a dedicated role with permission to create and use the `studio` schema. Give the controller a direct or session-pooled connection. The advisory lock lives on that session.
3. Mount a private JSON file with fields `host`, `port`, `user`, `database`, and `password`. Use `"ssl": true` for remote connections or an object containing `rejectUnauthorized: true` and your CA PEM in `ca`. Local Unix sockets use the socket directory as the host.
4. Point `DEVSTUDIO_DATA` at the stopped profile and `DEVSTUDIO_POSTGRES_FILE` at the credential file. Run the following commands and compare the digest, event cursor, attempt, lease and delivery counts.

```sh
npm run deployment-db -- import
npm run deployment-db -- verify
```

Import checks every event in order and compares the entire restored state, prompt overlay and event stream with the original JSON. A new profile can start empty. A pending marker lets the same import resume after a lost acknowledgement. Keep the completed `.studio-postgres.json` file with the profile. It binds the profile to its installation and prevents accidental file-mode startup. The old JSON files are a snapshot of the cutover.

5. Configure authenticated controller access and start the service. Set `DEVSTUDIO_STANDBY=1` on a second host to retry only ownership contention. Route traffic to a controller that answers authenticated `GET /api/startup` successfully. Run controllers under a supervisor with restart on failure. Monitor repeated startup failures, the database ownership loss message and the absence of a ready instance.
6. To bound simultaneous execution attempts, set `DEVSTUDIO_WORKSPACE_LIMITS_FILE` to a JSON file such as `{"*": 2, "restricted": 0}`. The default applies to each workspace. Zero drains new work. Reload by restarting both controllers with the same settings.

## Recovery behavior

An exclusive PostgreSQL session lock and a generation number fence controller writes. A dedicated Node worker performs database I/O. Each synchronous platform mutation waits for its transaction to commit. The store retains one versioned operational JSON document containing attempts, leases, settings and publication journals. A ledger append saves the matching state and event in one transaction before notifying SSE subscribers. The controller reloads the ordered outbox at startup. Clients can reconnect to the global stream with `Last-Event-ID`.

The claims table stores job identity, owner, deadline and outcome. Input, output and temporary command credentials stay in the live RPC channel. On takeover, the new generation abandons outstanding claims. The existing engine interrupts unfinished attempts and fences their leases. Resume from the last received checkpoint. The GitHub publisher reconciles intended operations with the verified branch head and existing draft on retry.

## Backup and restore drill

With all owners and standbys stopped, take a PostgreSQL custom-format dump and the matching [hosted profile snapshot](../deploy/hosted/README.md#offline-backup-and-recovery). The snapshot records a logical database digest while holding the ownership lock. Keep other writers stopped between these two operations. Capture the scoped object store and escrow the wrapping key separately. Restore with `pg_restore --exit-on-error` into a fresh database, and restore the profile and key at the original paths. Compare the output of `npm run deployment-db -- verify` on both installations before cutover. Check reachable Git refs and artifact digests against the snapshot. Keep the source installation stopped during recovery.

For reverse migration, run `npm run deployment-db -- export /new/empty-path` with a destination that does not exist. This writes the three current JSON files. On an isolated restored copy, install those files over the original cutover files and remove the PostgreSQL marker from that copy. Preserve the other profile data and key. Verify the restored copy before routing requests to it.

Run `DEVSTUDIO_TEST_POSTGRES=1 node --import tsx --test tests/postgres.test.ts` as an unprivileged Unix user with PostgreSQL server and client binaries on PATH. The test creates a private socket-only cluster. It migrates a fixture profile, tests fencing, loses ownership after a GitHub fixture push, resumes publication, checks a dump and volume restore, refuses a volume paired with the wrong database state, kills an active controller and resumes SSE on a standby.

Size the service for one writer and the full state and event history in memory. Measure commit latency and profile size with the pilot workload. A local failover test covers process loss. Cross-host volume fencing, managed database failover, service alerts, recovery objectives and a complete object and key restore need a deployment rehearsal.
