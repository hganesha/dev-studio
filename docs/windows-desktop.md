# Windows desktop launcher

The Windows 11 x64 launcher opens the Studio web UI in the user's browser. Local mode uses a single WSL2 Linux x64 distribution for Git, the coding harnesses, repository paths, credentials and controller state. Hosted mode opens the configured HTTPS origin directly.

## Start Studio

Run the per-user installer and choose **Dev Studio** in the Start menu. Select **L** for a local session, choose a WSL2 user distribution and leave the launcher window open. On the first run it installs the bundled Linux backend in that distro. The launcher reports whether Docker is available there, checks GitHub CLI login in that distro, and opens the browser after confirming the instance ID through Windows localhost forwarding. Use **F** in its window to add a repository with the Windows folder picker. **Q** requests an orderly stop from the owning launcher. A second launcher attaches to the same instance.

Select **H** and enter the team Studio URL for hosted use. A machine without WSL can use this option. For local setup, install WSL2, finish the distro's first-user setup, and install Git inside the distro. The bundled Linux x64 Node runtime targets current glibc distributions such as Ubuntu 24.04. Optional Docker integration must be enabled for the chosen distro. [Microsoft WSL setup](https://learn.microsoft.com/en-us/windows/wsl/install) · [WSL command reference](https://learn.microsoft.com/en-us/windows/wsl/basic-commands) · [WSL network access](https://learn.microsoft.com/en-us/windows/wsl/networking)

The installer records the active launcher under the user's registry hive. From PowerShell:

```powershell
$studio = (Get-ItemProperty 'HKCU:\Software\Dev Studio').Release
& "$studio\node.exe" "$studio\launcher.cjs" doctor --distro Ubuntu
& "$studio\node.exe" "$studio\launcher.cjs" local --distro Ubuntu --repo '\\wsl.localhost\Ubuntu\home\me\my checkout'
& "$studio\node.exe" "$studio\launcher.cjs" hosted --origin https://studio.example.com
```

The distro selection persists in `%LOCALAPPDATA%\Dev Studio\launcher.json`. Supply `--distro` to choose another instance. Supported checkout inputs are an absolute Linux path, a local drive path resolved by that distro's `wslpath`, or a UNC path under `\\wsl.localhost\<selected-distro>` or `\\wsl$\<selected-distro>`. Other UNC shares and relative paths produce an error.

Sign in to `gh` and the selected harness inside that distro. The launcher opens commands as its default Linux user, with system tool directories, `~/.local/bin`, `~/.npm-global/bin`, `~/.volta/bin` and `~/.local/share/pnpm` on PATH. For another Linux toolchain, link its executable into `~/.local/bin`. The backend and Studio CLI are at `~/.local/share/devstudio/backends/<digest>`. Use the API URL printed by the launcher with the CLI from that directory:

```sh
DEVSTUDIO_API=http://127.0.0.1:<port>/api ./bin/node --import tsx apps/control-plane/src/cli.ts startup
```

## Install, upgrade and sign

Build the installer on a machine with Docker Buildx and Linux amd64 support:

```sh
apps/desktop-windows/installer/build.sh apps/desktop-windows/installer/dist
apps/desktop-windows/installer/test-payload.sh apps/desktop-windows/installer/dist/DevStudio-Windows-x64.exe
```

The build packages a checksum-verified Windows Node executable, the launcher, a Linux Node runtime and dependencies, the built UI, registries and fixtures. It produces an unsigned candidate. On the release workstation, use an authorized code-signing certificate in the current user's Personal store, the Windows SDK's SignTool, and the issuer's timestamp service:

```powershell
.\apps\desktop-windows\installer\sign.ps1 -Installer .\DevStudio-Windows-x64.exe -CertificateThumbprint <thumbprint> -TimestampUrl <timestamp-service>
```

The script signs with Authenticode, timestamps and verifies the installer using Windows policy. The per-user installer creates one versioned release directory and switches the Start menu shortcut at the end. Stop the owning launcher before switching versions. Linux release installation verifies the archive and publishes it atomically into a digest-named directory. Profiles remain under `~/.local/share/devstudio/profile`; the encryption key stays in the distro's `~/.config/devstudio`. Uninstalling the Windows launcher preserves WSL profiles. An earlier installer can be reapplied to select its release; data-format compatibility must be checked for downgrades. [SignTool](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool)

## Release qualification

| Check | Environment |
| --- | --- |
| Distro/version selection, absent or stopped WSL, foreign UNC rejection, exact argument passing, credential environment boundaries and hosted selection | Deterministic host tests in `tests/windows-launcher.test.ts`. |
| Extract the candidate installer, verify its embedded archive, launch its bundled D0 backend, register a Unicode/space checkout, preserve CRLF bytes, attach a second client, stop and reopen an existing profile under a second backend-release digest. Verify encrypted secret access, immutable installation and a corrupt archive. | `test-payload.sh` uses unprivileged Linux x64 processes and substitutes the transport to wsl.exe. |
| Validate the production signer, run installer from Explorer as a standard user on clean Windows 11 x64, exercise Start menu and PowerShell commands, upgrade while preserving the profile, and uninstall. | Real Windows 11 and trusted release certificate. |
| With WSL absent open hosted Studio; with WSL1 select the setup path; with WSL2 stopped and running verify actual distro selection and Windows browser forwarding. Exercise a drive path, selected-distro UNC with spaces/non-ASCII, folder dialog, CRLF/worktree state, sleep/wake and Docker Desktop integration. Sign in to gh on Windows only, confirm the distro lacks login, then sign in inside WSL and recheck. | Real Windows 11, WSL2, and the chosen distro. |
