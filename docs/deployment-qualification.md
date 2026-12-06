# Deployment qualification

Local engineering checks on December 6, 2026. The [original architecture proposal](deployment-options-plan.md) and [work chunks](deployment-work-chunks.md) describe the intended release gates. This record distinguishes previously collected evidence, current local checks, and tests that require another environment. All deployment tests ran locally. External providers, models, GitHub and public webhooks were excluded from live acceptance.

## Desktop release candidate · D6

The signed Apple silicon images were exercised as upgrades from 1.0.3 to 1.0.4 and from 1.0.4 to 1.0.5 under disposable profiles. The Finder-style launch used a minimal PATH. Reopen, ledger retention, Keychain decryption and owned-process shutdown passed. Chromium loaded the Node fixture and created a plan. The bundled CLI selected native execution and approved it. Two fixture steps verified, one on a checkpoint retry. The downloaded patch matched its SHA-256 and the dirty tracked and untracked files were unchanged. The fixture used no model credentials. A second scenario cancelled one job, interrupted a separate job after its first edit and restarted Studio. The CLI confirmed the first job remained cancelled and the interrupted job had a checkpoint and a superseded lease. Resuming the interrupted job produced verified evidence.

The unsigned x64 Windows installer was cross-built and unpacked in Linux amd64. All seven payload checks passed, including checksum verification, immutable backend replacement, UI/API startup, and restoration of an encrypted setting and registered checkout. The Linux harness simulates the WSL launcher boundary. It cannot check Windows installation, forwarding, ACLs, Authenticode or OS integration.

| Execution harness | Prior Mac native evidence, December 5 | Mac packaged live run | Windows 11 / WSL2 live run | Docker with live model |
| --- | --- | --- | --- | --- |
| Codex | 0.171.0, App Server and exec, native login | Deferred | Deferred, including interactive controls | Deferred on both hosts |
| Claude Code | 2.1.236, streaming CLI, OpenRouter key. Native login had expired. | Deferred | Deferred | Deferred on both hosts |
| Pi | 0.82.1, JSON CLI, OpenRouter key | Deferred | Deferred | Unavailable pending egress and credential support |
| OpenCode | 1.19.6, JSON CLI, OpenRouter key | Deferred | Deferred | Unavailable pending egress and credential support |

See [D1–D5 evidence](desktop-d1-d5-acceptance.md) and [harness versions, tool events and authentication](desktop-harness-execution.md). A fresh account, real sleep and wake, notarization, Windows setup and upgrades, and repeated live publication from each installed package remain release gates. Use only a disposable GitHub repository for live publication.

## Hosted and hybrid

| Chunk | Local checks and implementation | Remaining release checks |
| --- | --- | --- |
| [H0](worker-enrollment.md) | Runner-specific enrollment, TLS transport, transfer disclosure, oversized source and checkpoint references, stale result fencing and replacement worker recovery. | Reach a separate Linux worker from each installed desktop and rehearse a network partition. |
| [H1](../deploy/hosted/README.md) | Hosted controller starts without local discovery. Scoped grants check API, streams and artifacts. OIDC and CLI flows use local credentials and a simulated issuer. Local paths and repository execution are refused. | Production issuer, proxy headers, token expiry and revocation across actual clients. |
| H2 | App installation bindings, pinned Git history, signed webhook processing, removal and idempotent draft delivery use Git and GitHub fixtures. | Private App installation with no PAT, live webhook retries, uninstall during a queued write and a single verified draft. |
| H3 | A controller and separate Docker daemon exercised App import, approval, execution, independent verification and publication against a simulated GitHub API. Offline restore checks Git, evidence and encrypted credentials. | Encrypted host volumes, real certificate chain, two desktop clients, customer network and worker-side credential inspection. |

## Managed builds and persistence

| Chunk | Local coverage | Remaining release checks |
| --- | --- | --- |
| C0 | Local Docker and provider drivers implement the same submit, status, reuse and cancellation contract. Pool tests distinguish VM inventory from enrolled workers. | Match the same lifecycle with real providers. |
| C1 | Build journals, approved mirror digests, recipe and environment identity, signing and worker-side admission. Tests reject substituted content and wrong platform. | Cold and warm builds, signatures, private mirror access and verification on a second fresh VM. |
| C2 | Challenge-bound identity, expiring worker tickets, heartbeat, quota, drain, replacement and restart grace. | Boot, degrade, rotate credentials, drain and prove all compute and disks were removed. |
| C3 | Hosted HTTP approval requests capacity from zero and waits for a registered pull channel. Azure is the first pilot template. | Run the full App-to-draft scenario with a budget, record cost and latency, and inventory resources after teardown. |
| [S1](deployment-recovery.md) | A disposable PostgreSQL cluster exercises migration, session fencing, claim replay, a simulated lost push response, active process loss and SSE reconnect on standby. | Cross-host volume locking, managed failover and performance with production history. |
| [S2](worker-enrollment.md#archive-and-restore) | Local Docker transferred a Git history over 16 MiB and a patch over 8 MiB. Tests cover reference expiry, workspace scope, tampering, cleanup and cold restore. | Provider retention, version recovery and sustained transfer throughput. |
| S3 | PostgreSQL dump and matching volume restore, mismatched snapshot refusal, scoped limits, pinned key references and readiness, disk and backup alerts. | Rehearse full managed restore, alert delivery and measured recovery objectives. One writer plus standby is supported. Active-active writes remain disabled. |

The controller still needs a persistent volume for Git, local artifacts, build journals and profile metadata. Cloud object storage covers transport and explicit archives. Back up the rest using the [offline procedure](../deploy/hosted/README.md#offline-backup-and-recovery). Database snapshots retain operational state as a versioned document and replay the ordered event history in memory.

## Provider and specialized workers

| Target | Local evidence | Real-environment gate |
| --- | --- | --- |
| [P-AWS](../deploy/aws/README.md) | CodeBuild, ECR, EC2 Auto Scaling and STS request tests, S3 and Secrets Manager doubles, CloudFormation lint. | IAM, IMDSv2, RDS, KMS, registry admission, scaling, restore and teardown. |
| [P-Azure](../deploy/azure/README.md) | ACR Tasks, VM Scale Sets, offline CMS attestation, Blob and Key Vault doubles, compiled Bicep. | Managed identity, private endpoints, Flexible Server, scaling, restore and teardown. |
| [P-GCP](../deploy/gcp/README.md) | Cloud Build, Artifact Registry, instance group and signed identity tests, storage and secret doubles, Terraform validation. | Service accounts, Cloud SQL, KMS, registry access from a fresh VM, scaling, restore and teardown. |
| [X-Mac](native-workers.md) | Native Darwin probes, simulator capacity, Linux refusal and a Swift build on a separate registered Mac process. | Dispatch from a Windows browser and qualify the required simulator and Xcode versions. |
| [X-Win](native-workers.md#native-windows-x64) | Portable path, shim and PowerShell tests. C# 5 compilation with Mono on Linux ARM64. | Run the Win32 self-test, SDK/MSBuild job, tree cancellation and low-integrity checks from a Mac client. |
| [X-K8s](../deploy/kubernetes/README.md) | Opt-in Job adapter exercises pinned source, deny-by-default policy checks, execution, streaming input, isolated service containers, checkpointing and cleanup against a simulated cluster. | Real admission, image identity, egress, node loss and cleanup. Keep unqualified workloads out of automatic scheduling. |
| [X-Tenant](../deploy/tenants/README.md) | Two independent hosted controllers rejected cross-tenant access and isolated queues, grants, secrets, caches and quotas. One installation was restored while the other ran. | File-backed installations only. Qualify separate Linux accounts, volumes, TLS routing, live identity providers and dedicated fleets. |

## Local test runs

The full regression run used an isolated checkout of `58988d0` with the web assets built and PostgreSQL enabled. It passed 568 tests and skipped 37, with zero failures. The final deployment suite at `a1eb766` ran 81 tests with 78 passes, three skips and zero failures. The skips were the native Windows SDK build, Win32 cancellation and file protection, and the live model connectivity check. Counts overlap between runs.

TypeScript, the web build and the control-plane and model-proxy OpenAPI checks passed. Adapter conformance passed 15 tests. The three opt-in ACP negotiations skipped because the OpenCode, Claude and Pi bridge executables were unavailable. Both Azure Bicep templates compiled. CloudFormation lint and Terraform validation passed without applying infrastructure.

## Candidate artifacts

The local builds use code revision `a1eb766`. The macOS signature has no timestamp or notarization. The Windows installer has no Authenticode signature. The following SHA-256 values identify only these test builds.

| File | SHA-256 |
| --- | --- |
| Dev-Studio-1.0.5-arm64.dmg | `9de0ef29b8eaae473a3d72ee6e5ec27f2a23145d2ab0c992ffba36d433515f9c` |
| DevStudio-Windows-x64.exe | `ddf7c51a0cbfbd5b9e83a7fdab958cc419dcbd2b79e8d7848ccb5eff670f5ec6` |

## Repeat the local checks

Run these commands from the checkout with Bash, Node, npm and Git. Build the web UI before exercising the bundled API docs. For the optional local integrations, install Docker, PostgreSQL server and client binaries, Swift and Playwright with Chromium. Run PostgreSQL as an unprivileged Unix account. Keep live network and publication switches unset.

```sh
npm ci
npm run typecheck
npm run build:web
npm test
npm run conformance
DEVSTUDIO_TEST_POSTGRES=1 DEVSTUDIO_TEST_DOCKER=1 DEVSTUDIO_TEST_XCODE=1 \
  node --import tsx --test --test-concurrency=4 \
  tests/{api-docs,aws-managed-runtime,cloud-gcp,cloud-store,control-plane-access}.test.ts \
  tests/{desktop-startup,desktop-target,docker-services,hosted-health,hosted-pilot,hosted-sign-in}.test.ts \
  tests/{kubernetes-batch,managed-hosted,managed-runtime,native-workers,openapi,postgres}.test.ts \
  tests/{remote-transport,runner-objects,tenant-installations,windows-job,workspace-limits}.test.ts
DEVSTUDIO_RELEASE_JOURNEY=1 python3 apps/desktop-macos/smoke.py PREVIOUS.dmg CANDIDATE.dmg
apps/desktop-windows/installer/test-payload.sh DevStudio-Windows-x64.exe
```

Store the installer digests, test logs and platform-specific skips with the candidate. No skipped lane counts as qualified.
