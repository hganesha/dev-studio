# Desktop coding harnesses

The local controller or enrolled runner resolves model access in the process that launches the CLI. On Windows, configure the selected WSL2 distribution and run the qualification command inside it. Registration, verification and GitHub publication use separate credentials and environments.

## Settings → Credentials

Choose a registered runner, then set the credential source for each coding agent. **Test** checks the current selection without saving it. **Save** applies the choice to future attempts on that runner. **Automatic** removes the override and restores the runner’s existing configuration. Administrators manage these choices when Studio requires sign-in.

- **CLI login.** On a local loopback Studio without an auth file, **Sign in** requests a terminal on the controller. Complete the agent’s own flow there. If no terminal opens, run the command shown in the row. On a shared controller or remote native worker, run it as the executing user on that machine. For Pi, enter `/login` in the interactive session. For Pi and OpenCode, enter the provider ID when the login store has several providers. On macOS choose Keychain for a Claude login stored there.
- **Saved API key.** Under **Model providers**, choose OpenAI or Anthropic, enter a name and key, then **Save connection**. **Test access** requests the provider’s model list. Compatible native agents on the controller can use saved keys with the provider’s default address. Select the connection in the agent row and save. The controller stores the key encrypted and resolves it for the agent’s private launch environment. Use this option only for trusted native work. A connection cannot be used by a task in another Studio workspace.
- **Runner environment.** Choose a variable already set in the executing process. Restart the controller or daemon after changing its environment. No secret value crosses the runner channel. Update the daemon for credential checks and explicit selections (runner job protocol v4). Older daemons can continue using Automatic.
- **Docker.** Choose an environment variable on the worker. Login files never enter the container. For supported local Docker runs, a profile that uses Studio’s model proxy takes precedence. Configure it in **Settings → Agents**.

A native test checks the executable and whether the selected input is readable and unexpired when expiry is known. Docker checks the input on the host and verifies the image at dispatch. Testing a saved key also contacts the provider. An offline check cannot detect a token revoked by its issuer. Studio never starts a paid coding turn during a credential test.

An explicit selection replaces the normal lookup for that agent and runner. Local installed-agent planning also uses the local native selection. API planning still follows the project’s planning route. If a key is revoked or a selection becomes unavailable, select a replacement or restore **Automatic**.

## Automatic selection and host configuration

| CLI | Runner selection | Supported modes |
| --- | --- | --- |
| Codex | `DEVSTUDIO_CODEX_CREDENTIAL=login` for the conventional Codex login, or `env:CODEX_API_KEY` or `env:OPENAI_API_KEY` | App Server supports steering, user replies and one-time approvals. The exec fallback supports headless execution. |
| Claude Code | `DEVSTUDIO_CLAUDE_CREDENTIAL=env:ANTHROPIC_API_KEY`, `env:CLAUDE_CODE_OAUTH_TOKEN`, `login` for the credentials file, or `login:keychain` for the current macOS user's Claude Code entry. Native runs can explicitly select `env:OPENROUTER_API_KEY`. | Headless streaming CLI with the existing tool policy. |
| Pi | `DEVSTUDIO_PI_CREDENTIAL=env:ANTHROPIC_API_KEY`, `env:OPENAI_API_KEY`, `env:GEMINI_API_KEY`, `env:OPENROUTER_API_KEY`, or `login:<provider>` | Headless JSON CLI. The work package's selected model and thinking level apply. |
| OpenCode | `DEVSTUDIO_OPENCODE_CREDENTIAL=env:OPENAI_API_KEY`, `env:ANTHROPIC_API_KEY`, `env:OPENROUTER_API_KEY`, or `login:<provider>` | Headless JSON CLI. The runner can pin a provider and model with `DEVSTUDIO_OPENCODE_MODEL`. |

### Finder and Windows Explorer launches

Create `~/.config/devstudio/harness-credentials.json` in the executing user's home. On Windows, create it **inside the selected WSL distribution**. The launcher can then use an existing native login without a login-shell environment. Each value is a credential reference. The file accepts the selectors in the table above and rejects raw tokens, paths, unknown harnesses and other fields.

```json
{
  "codex": "login",
  "claude": "login",
  "pi": "login:anthropic",
  "opencode": "login:openrouter"
}
```

For a Claude login stored in the Mac Keychain, use `"claude": "login:keychain"`. An environment selector in the JSON still requires its named variable to exist in the executing process. The runner first honors its explicit `DEVSTUDIO_<HARNESS>_CREDENTIAL` override, then the saved native selection, then the legacy defaults. An invalid saved selection fails readiness. The WSL runner locates its Linux account home from its user database even if a Windows shell supplied another `HOME`.

An explicit selection is binding. Missing input, malformed login data and a known expired access token fail readiness. Renew a login on the executing machine and dispatch again. The legacy default picks the first populated compatible variable, then the conventional native login for Codex. Claude's OpenRouter route always requires an explicit selection. Its native process receives the scoped authentication token and OpenRouter's fixed Anthropic-compatible URL. [OpenRouter's Claude Code configuration](https://openrouter.ai/docs/guides/coding-agents/claude-code-integration)

Native jobs get a per-attempt, owner-only home outside the checkout. Preflight tests the executable and selected credential with the same home and working directory as launch. Pi and OpenCode copy a single provider entry. File-backed inputs have owner-only permissions. An attempt releases its home at completion or cancellation. The next worker startup that provisions a runtime cleans up homes belonging to terminated workers. Verification runs in its own home. Docker accepts selected environment credentials subject to the image's existing model-egress policy. Host login files stay on their native runner.

## Execution-only qualification

Run one check for each CLI with the saved native selectors or explicit environment overrides. Each check creates a throwaway repository, disables model planning, dispatches a one-file fix, and requires a real tool event, an unchanged source checkout, and a clean-checkout regression test that fails on the baseline and passes on the candidate. The JSON result reports the executing OS, architecture, runtime, mode, CLI version and credential method. Accounts and token values stay out of the output.

```sh
DEVSTUDIO_CODEX_CREDENTIAL=login npm run harness-check -- --harness codex
DEVSTUDIO_CLAUDE_CREDENTIAL=env:ANTHROPIC_API_KEY npm run harness-check -- --harness claude
DEVSTUDIO_PI_CREDENTIAL=env:OPENROUTER_API_KEY npm run harness-check -- --harness pi --model openrouter/openai/gpt-4.1-mini
DEVSTUDIO_OPENCODE_CREDENTIAL=env:OPENROUTER_API_KEY npm run harness-check -- --harness opencode --model openrouter/openai/gpt-4.1-mini
```

Use `--timeout-min` to bound each execution. For Codex exec, add `DEVSTUDIO_HARNESS_INTEGRATION=codex:exec`. Run `node --import tsx --test tests/desktop-harness.test.ts tests/harness-capabilities.test.ts tests/codex-interactions.test.ts` for synthetic credential failures, native cancellation, headless limitations, and interactive App Server approvals, steering and user replies. Repeat the four live checks, private-home tests and interaction tests inside the chosen Windows 11 x64 WSL2 distribution for Windows release qualification.

## Qualification on December 5, 2026

Each macOS 27.0.1 arm64 native run below changed only `money.js`, preserved the original checkout, and passed independent baseline/candidate regression verification.

| Executing CLI | Integration | Selected credential | Tool events |
| --- | --- | --- | ---: |
| Codex 0.171.0 | `codex.app-server` | Native Codex login | 12 |
| Codex 0.171.0 | `codex.exec` | Native Codex login | 7 |
| Claude Code 2.1.236 | `claude.cli` | OpenRouter API key | 14 |
| Pi 0.82.1 | `pi.cli` | OpenRouter API key | 8 |
| OpenCode 1.19.6 | `opencode.cli` | OpenRouter API key | 4 |

The separate Claude native-login attempt failed readiness on its expired access token. macOS rejected the registry's older OpenCode 1.0.100 executable with an invalid signature. The successful OpenCode run used 1.19.6 installed in a disposable prefix. Windows 11 x64 with WSL2 still needs all four live harness checks and the interactive Codex exercise. The macOS capability tests used the actual Codex CLI and a local model fixture for deterministic steering, approvals and replies.

A second macOS run used a clean GUI-style environment containing only PATH, HOME, TMPDIR and LANG. The saved selectors resolved the native Codex login and the selected OpenRouter entries in native Pi and OpenCode credential stores. All three CLIs performed a real edit and passed the independent regression check. Claude resolved its selected native login and reported that it had expired. The synthetic tests cover a valid Claude file as well as WSL account-home selection when the incoming HOME points at a Windows account.
