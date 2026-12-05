# Desktop startup contract v1

The macOS launcher and Windows/WSL launcher use the same local backend entry point. A launcher chooses a profile, obtains its Studio origin and API URL, and opens the origin in the user's browser. The existing Studio CLI uses the returned API URL through `DEVSTUDIO_API`. The contract lives in [startup.ts](../packages/desktop-host/startup.ts).

## Try a source installation

From the checkout, run the following in a macOS or WSL shell. The local command stays in the foreground when it starts the controller.

```sh
npm ci
npm run build:web
npm run --silent desktop -- local --data-dir "$HOME/devstudio-profile" --port 8080
```

Open the returned `origin` in a browser. In another terminal, use the returned `api` for the CLI. Repeating the desktop command for the same data directory prints the existing endpoint and exits. Pass `--port 0` on first launch to let the OS select a free port. The requested port applies only when starting a new controller.

```sh
DEVSTUDIO_API=http://127.0.0.1:8080/api npm run --silent cli -- startup --json
DEVSTUDIO_API=http://127.0.0.1:8080/api npm run --silent cli -- repos --json
npm run --silent desktop -- hosted --origin https://studio.example.com
```

Hosted selection validates the origin and returns `mode`, `origin` and `api` immediately. Opening the browser or making an authenticated CLI request establishes connectivity. A local launch emits a single JSON line on stdout once the UI, API, and local inventory are ready. Diagnostics go to stderr and startup errors exit nonzero. The original `npm start` and `npm run dev` commands retain their existing configuration and file-store defaults.

## Launcher integration

| Consumer | Contract |
| --- | --- |
| D1 macOS / D2 Windows | Implement `DesktopHost` for selecting a repository path in the backend and returning an opaque credential reference. `openProfile(profile, host)` calls `host.startOrAttach` only for a local profile. To supervise a backend process directly, invoke the bundled Node executable with `--import tsx apps/control-plane/src/desktop.ts local --data-dir <backend path> --port 0`. Keep the TS sources, UI build, registries, dependencies and native lock binding available to that process. WSL paths and process handles belong to the selected distro. |
| Owner lifecycle | A local result reports `ownership` as `started` or `attached`. Keep the original child handle only for a started process. SIGINT/SIGTERM request orderly shutdown on Darwin and inside WSL. In-process consumers get a `shutdown()` function on the started session. Shutdown refuses while a mutation or execution is active. Finish or cancel work before retrying. Closing an attached client has no effect on the controller. |
| D3 runtime selection | `GET /api/startup` and the CLI's `startup` command return the same version, per-start instance ID, readiness, backend OS/arch, access mode and capability inventory. Use the backend platform for display and the environment planner for target selection. The startup inventory describes discovered CLIs and runtimes. Per-attempt qualification remains in preflight. |
| D4 harness / D5 GitHub | Resolve the selected credential reference on the host that will consume it. Startup's inventory contains names and availability only. Existing authenticated servers require their usual Studio credentials for API reads. |

The receipt and advisory locks belong to the local backend's data directory. Use a local filesystem with OS file locking, including the distro filesystem for WSL. The OS releases locks if the owner dies. A new owner reconciles stored attempts; it publishes a fresh readiness receipt after startup. An occupied port produces a recovery message before Studio opens its operational stores. The private readiness receipt is launcher implementation detail. Clients should use the command or the typed contract.

## Verify a launcher change

Run `npm run typecheck` and `node --import tsx --test tests/desktop-startup.test.ts`. The tests exercise concurrent processes, graceful shutdown, crash recovery, port conflict, cross-origin refusal, hosted selection and CLI state. For the UI/CLI round trip, make Playwright and its Chromium executable available to the test process. The browser loads fixtures through Studio, the CLI reads them and registers another repository, and the browser displays that repository after reload. Check the test report for the browser result. [Startup tests](../tests/desktop-startup.test.ts)

## Personal GitHub delivery

In Settings → Repositories, enter the active GitHub.com login and choose **Use GitHub CLI account**. The CLI equivalent is `npm run cli -- github-account LOGIN`. Omit the login to inspect the selection. Use `github-account --token` to return to the configured token. The controller invokes `gh` on its own host. For Windows desktop, run `gh auth login` in the launcher's selected WSL distro.

Each validated pull-request delivery records the login, host, account ID and repository ID. Retries and group compensation require that identity and repository to match. Patch-bundle delivery works offline.

To qualify a signed-in account against a disposable initialized repository, set `DEVSTUDIO_TEST_GITHUB_ACCOUNT` and `DEVSTUDIO_TEST_GITHUB_REPO` (owner/name), then run `node --import tsx --test tests/personal-github-live.test.ts`. The test leaves a delivery branch and a draft pull request and prints its URL and verified commit.
