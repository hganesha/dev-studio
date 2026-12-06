# Dev Studio

Dev Studio is a local-first workspace for planning, running, and reviewing coding tasks across one or more repositories. Describe a change, choose a coding agent, and approve the plan. Studio runs the work in private checkouts, verifies the result independently, and delivers a branch, a patch, or a GitHub pull request.

You can use **Codex, Claude Code, OpenCode, or Pi**. The built-in demo runs without an agent account, a model API key, Docker, or a GitHub connection.

See the [requirements and implementation status](docs/requirements-and-status.md) for acceptance criteria, current limits, and planned work.

## Quick start

From the repository root, use Node.js 20.19+ on the 20.x line or 22.12+ on newer lines, npm 10+, and Git. On Windows, run the source commands in WSL2.

```sh
npm ci
npm start
```

Open [Dev Studio](http://127.0.0.1:8080). The server builds the web app and serves it alongside the API. It stores local state and evidence in `.devstudio-data/`. Set `PORT` or `DEVSTUDIO_DATA` before startup to change those defaults.

### Try a complete task without credentials

Run this in a shell with Bash after `npm ci`. You can leave the web app running.

```sh
npm run demo
```

The demo starts its own temporary controller and prints the workspace path. A scripted agent works on the sample `node-service` repository. Two steps run in parallel, one recovers from an intentional failure, and a third waits for their integrated changes. The script answers an approval request, steers the agent, and checks the result.

Look for two `Delivered` lines and a final line ending in `completed with 4 attempts on fixture.acp`. The temporary workspace holds the evidence. To see the scenario in your own Studio, follow the steps below.

1. In **Work → Developer**, choose **Load conformance fixtures**.
2. Select only **node-service** and enter “Add farewell and emphasis helpers to the greeting service.”
3. Under **Advanced options → Kind of work**, select **Conformance demo**. Choose **Make a plan**, then **Approve and start**.
4. Review the first two steps and choose **Deliver changes**. Studio starts the final step after integration. Review and deliver it, then look for **3 of 3 steps done**.

The sample checkout includes an uncommitted README edit and an untracked `scratch.txt`. Both should still be there after delivery.

## Run a task on your code

Install a coding agent on the machine that will run the task. Open **Settings → Credentials**, choose the runner, and find the agent in the list.

- **CLI login** opens the agent’s sign-in flow in a terminal on a local desktop. On a remote native runner, run the command shown on that machine.
- **API key** lets you add an encrypted OpenAI or Anthropic key under **Model providers**. Choose **Test access**, then select the saved key for a compatible local native agent.
- **Runner environment** uses a variable already set on the executing machine. Use this option for remote or Docker runners that need an API key.

Choose **Test** to check the selection before saving it. **Save** applies it to future attempts for that agent and runner. Choose **Automatic** to restore the runner’s defaults. The [harness setup guide](docs/desktop-harness-execution.md) covers login files, Docker proxy precedence, and what each test checks.

| Stage | What to do |
| --- | --- |
| **Work** | Choose **Add a folder** or **Import from GitHub**. Describe the change and select one or more repositories. Under **Advanced options**, choose a source branch, limit work to a subfolder, set a delivery target, or supply an acceptance command. |
| **Plan** | Inspect the proposed steps, dependencies, writable paths, skills, and checks. Review the runner and network policy in **Run settings** before choosing **Approve and start**. |
| **Run** | Follow each attempt and its child sessions. Answer questions, approve or deny individual actions, send instructions, or resume from a checkpoint. **Work → Needs your attention** collects outstanding decisions across tasks. |
| **Review** | Inspect diffs, verification results, tool calls, and any captured HTML preview. For changes, choose **Run settings → Deliver as** to override the repository default. Read-only tasks produce reports with source citations. |
| **Deliver** | Follow the combined checks and see the branch, patch file, or draft pull request for each repository. Integration can unlock dependent steps. |

For example, choose **Fix a bug** and give Studio a regression command such as `node test.cjs` plus a distinctive failure message such as `wrong total`. Studio checks that the approved baseline fails for that reason and the candidate passes. An acceptance command such as `npm test` checks the rest of the project.

### Choose what Studio verifies

The **Kind of work** setting controls which evidence Studio requires. Leave **Work it out for me** selected to infer the workflow from your request.

| Workflow | Verification |
| --- | --- |
| Add a feature or start a new project | Run the supplied or inferred acceptance command in a fresh checkout. A new Git repository can receive its first commit on a delivery branch. |
| Fix a bug | Reproduce the expected failure on the baseline and verify the fix on the candidate. |
| Read-only review or audit | Check that source files stayed unchanged and validate findings against the pinned source. An audit accounts for each requested control. |
| Modernization or conversion | Compare JSON observations from the original and candidate implementations. Modernization also checks compatibility commands. |
| Performance | Check correctness, alternate baseline and candidate measurements, and compare the medians against a required improvement. |
| Migration | Seed disposable state, run the migration, compare normalized records, then recover and check the original state. |

<details>
<summary>Advanced verification inputs and UI previews</summary>

Enter verification JSON in **Advanced options** or pass a file to `npm run cli -- initiative` with `--checks-file`. Plan approval pins these inputs.

- **Modernization** uses `probe` and a `compatibility` list of objects with `name` and `command`. The commands must pass on both trees.
- **Conversion** compares `probe` on the source with `targetProbe` on the candidate. Set `tolerance` for absolute numeric differences.
- **Performance** uses `test`, `probe`, `metricUnit`, `direction`, `minimumImprovementPct`, and 3–15 `samples`. The probe emits a value and unit, for example `{"value":42,"unit":"ms"}`.
- **Migration** uses `prepare`, `sourceProbe`, `probe`, `targetProbe`, and `recover`. Use `migrationOrder` and `byRepository` for ordered, repository-specific stages.
- **Audit** takes a list of control IDs in `controls`. Unassessed controls need an explanation.

For a static preview, set `checks.preview` to `{"path":"dist/index.html"}` in the API request. If your project generates the page, add its build command in `checks.preview.build`. The verifier captures the page from a fresh checkout. The preview supports inline CSS and embedded images, with scripts, forms, and external resources disabled. Try **Work → Developer → Run UI preview fixture**.

</details>

## Configure a project

A project groups repositories and their defaults. **Settings → Projects and repositories** shows where each value came from. Unless policy locks it, a task setting takes precedence over its repository, project, workspace, installation, and finally Studio’s built-in default.

### Planning and repository context

Enable **Break into steps** for a larger request. Choose the planning route in **Projects and repositories**. An installed agent can inspect a read-only snapshot. Alternatively, add a model provider in **Settings → Credentials** and select the OpenAI Responses or Anthropic Messages API for planning.

The API planner receives the rendered planning prompt with the request and scoped file list. It has no tools or checkout access. Review **What is sent** before planning. The plan records the route, model, and any fallback to an installed agent. Executing the plan still requires a compatible coding agent.

- **Settings → Prompts** lets you edit versioned templates, test planning prompts, and compare named variants. Evidence records which prompt produced a plan or task brief.
- **Study the existing code first** adds repository knowledge tied to the pinned commit. This optional scan uses the `gh-model` compiler at `../gh-model/repo-intelligence`. Set `DEVSTUDIO_RKP_ENGINE` and `DEVSTUDIO_RKP_PYTHON` for another installation. Rules run locally. Model-assisted analysis is opt-in, and restricted repositories use rules only.
- **Skill profiles** let a project or repository select domain skills alongside the workflow skill. Bundles cover code review, UI design, database work, and browser testing. Review scanner suggestions before saving. The plan pins the skill versions and records how the agent receives each bundle.

### Agents and tools

In **Settings → Agents**, choose integrations, configure model tiers, or create an execution profile that combines an agent, integration, model connection, and tier choices. Assign the profile to a project or workspace. A plan retains its selected profile.

| Agent | Integration choices |
| --- | --- |
| Codex | Automatic selection uses App Server when Codex CLI 0.171 or later exposes the command. App Server supports live steering, replies, and one-time approvals. The headless fallback uses `exec`. |
| Claude Code | Streaming CLI or the Claude Agent bridge for the Agent Client Protocol (ACP). |
| OpenCode | Headless CLI or its ACP stdio agent. |
| Pi | JSON CLI or the opt-in Pi ACP bridge. Pi ACP cannot run steps that require Studio tools. |

The runner checks the selected integration before dispatch. **Run** shows which steering options it supports, from sending an instruction immediately to saving it for the next attempt. Unanswered tool approvals expire after 30 minutes by default, or sooner if the attempt reaches its time limit.

Studio can expose approved tools over the Model Context Protocol (MCP) for a single attempt on a native, Docker, or remote runner. An agent can report a blocker, request an environment change, record a decision, submit feedback, or validate a contract. A project with an approved GitHub tool connection can also let a step read CI results for its own pull request. Studio keeps the GitHub token on the controller and records tool activity for review.

## Execution and delivery

### Workspaces, environments, and recovery

- **Source isolation.** Studio pins a Git commit and creates private checkouts for execution. A shared step can work across several repositories, with separate read and write scopes. Studio splits the result by repository and checks the combined changes before delivery.
- **Environments.** Preview dependencies, version locks, policy decisions, and runner eligibility before provisioning. Inferred requirements can require approval. Docker supports disposable PostgreSQL and Redis services, with fresh state for verification.
- **Runtime selection.** Use native execution for trusted work. Select Linux Docker for container isolation. A desktop plan pins the selected target for execution, retries, and verification. Changing that target requires a new plan revision.
- **Model access.** Compatible Docker runs can use a proxy that signs provider requests with the bound model connection’s key. Host login files stay on the native machine. Configure credentials on the executing worker for integrations that use runner credentials.
- **Recovery.** Studio records interrupted work after a restart. Resume from the last available checkpoint. An expired or replaced execution lease prevents a stale worker from submitting results.

### GitHub and local delivery

For local Git delivery, choose a branch that is free of active checkouts or let Studio create a delivery branch. A folder destination receives a patch file. Neither option requires GitHub.

For a multi-repository delivery, Studio checks every repository before publishing. If publication fails partway through, Studio tries to undo the writes and lists anything that still needs manual cleanup.

To publish an npm package, open an eligible step in **Plan → Publish as a package** before approval. Choose the registry and credential variable. Studio verifies that the version increased and publishes the package after all repositories in the group have been delivered.

To use GitHub, register a GitHub App in **Settings → Connections**, add its installation, and import or bind the repository. Studio uses short-lived credentials scoped to that repository. For unbound repositories, select a personal GitHub CLI account or configure `DEVSTUDIO_GITHUB_TOKEN` on the controller.

For pull requests Studio delivered through the App, **Deliver** shows CI checks, reviews, and merge requirements. An approver can mark a draft ready and, once GitHub’s requirements are met, merge it or join the required merge queue. If the head or base changes, recheck before authorizing. A queued request remains pending until GitHub confirms the merge.

### Desktop and shared installations

| Deployment | Setup |
| --- | --- |
| macOS | The [Apple silicon launcher](apps/desktop-macos/README.md) starts a local backend or opens a team Studio. |
| Windows | The [Windows 11 x64 launcher](docs/windows-desktop.md) runs the local backend in a WSL2 distribution. Install Git and configure agent credentials inside that distribution. Hosted mode opens a team Studio directly. |
| Source or team controller | See the [desktop startup contract](docs/desktop-startup.md) for profiles and readiness, and [execution targets](docs/desktop-targets.md) for runner selection. |

The default local server listens on loopback without credentials. For shared access, terminate TLS at a reverse proxy, set `DEVSTUDIO_PUBLIC_ORIGIN` to the public HTTPS origin, and set `DEVSTUDIO_AUTH_FILE` to a private JSON file outside the checkout. Set `DEVSTUDIO_HOST` to the intended listening address.

The file contains an array of identities with `id`, `role`, and a unique random `token` of 32–256 characters. Use `workspaces` and `projects` to limit visibility. The roles are `viewer` for inspecting work, `operator` for running approved tasks, `approver` for authorizing plans and delivery, and `admin` for managing the installation. A `runner` identity also needs a matching `runnerId`.

The [Linux Docker worker guide](docs/worker-enrollment.md) covers enrollment as a service, restricted pool and workspace grants, large workspace transfers, checkpoint recovery and offline backups.

On a provisioned worker with this checkout and its dependencies, set `DEVSTUDIO_TOKEN` to the runner’s token and start the pull daemon. Replace the example URL and runner ID with your own.

```sh
npm run runner -- --api https://studio.example.com/api --id builder-07 --jobs --runtime docker
```

Without `--jobs`, the worker only reports inventory. Use `--runtime native` for a trusted native worker. Enroll only machines authorized to read the source and Git history reachable from the approved commit.

The [deployment options plan](docs/deployment-options-plan.md) compares macOS and Windows desktops, hybrid workers and cloud installations. For a controller that delegates repository commands to workers, follow the [hosted pilot guide](deploy/hosted/README.md). It covers OIDC, the CLI, GitHub App delivery, TLS, backups and monitoring. See [PostgreSQL recovery](docs/deployment-recovery.md) for standby and migration.

The managed Docker pilot has separate [AWS](deploy/aws/README.md), [Azure](deploy/azure/README.md) and [GCP](deploy/gcp/README.md) adapters. Review the [deployment qualification record](docs/deployment-qualification.md) before choosing a target. It distinguishes local checks from release tests that require hardware, credentials or a cloud environment.

## CLI, API, and development

With Studio running, use a second terminal to inspect the same controller.

```sh
npm run cli -- startup
npm run cli -- repos
npm run cli -- runners
npm run cli -- help
```

Set `DEVSTUDIO_API` to the controller URL including `/api` and `DEVSTUDIO_TOKEN` for authenticated access. The [control-plane OpenAPI specification](docs/openapi.yaml) covers the UI, CLI, desktop launchers, runner routes, and GitHub webhook. The [model proxy specification](docs/model-proxy.openapi.yaml) describes the private Docker sidecar.

### Browse and test the APIs

Open **Settings → API documentation** or visit [the local API docs](http://127.0.0.1:8080/api-docs/) on the running controller. Each API has a searchable Redoc reference, Swagger UI, and a YAML download. Studio serves the assets locally. Shared controllers require the same sign-in and permissions as the rest of Studio.

To try a read-only request, open **Control plane API → Open Swagger UI**, filter for `/api/startup`, expand **GET**, and choose **Try it out → Execute**. Requests go to the current controller. Write operations can change real data or start work. Swagger UI does not persist tokens across reloads. The model proxy is private to each Docker job, so its Swagger page is browse-only.

After editing either specification, run `npm run docs:api` to refresh the files under `apps/studio-web/dist/api-docs/`. The web build and development controller generate them automatically. CI validates both definitions and checks the control-plane contract against registered routes and sample responses.

| Command | Purpose |
| --- | --- |
| `npm run dev` and `npm run dev:web` | Start the controller and Vite development server in separate terminals. |
| `npm run typecheck` | Check TypeScript across the repository. |
| `npm run docs:lint` | Validate both OpenAPI 3.1 specifications. |
| `npm run docs:api` | Validate and rebuild the API reference and Swagger UI. |
| `npm run build:web` | Build the production web app and API documentation. |
| `npm test` | Run the unit, integration, and end-to-end suites. Some tests skip when optional tools or credentials are unavailable. |
| `npm run conformance` | Check harness and runtime adapter contracts. |
| `npm run harness-check -- --harness codex` | Run a live edit and regression check with an authenticated agent. This can incur model charges. |

Start with the [controller](apps/control-plane/src/platform.ts), [web app](apps/studio-web/src/main.tsx), or [runner daemon](apps/runner-daemon/src/daemon.ts). The [packages](packages/) implement planning, execution, verification, and delivery. [Adapters](adapters/) connect agents and runtimes. [Registries](registries/) define components, skills, and policies.
