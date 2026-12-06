# Dev Studio for macOS

Open the disk image and drag **Dev Studio** to Applications or your personal Applications folder. **Run on this Mac** starts the bundled backend and opens Studio in your default browser. **Connect to a team Studio** accepts the team's HTTPS origin. **Add repository** uses the native folder picker and registers the resolved folder against the current local controller.

The first target is Apple silicon. Local repository work requires Git, and model-backed work requires an installed, authenticated harness. Finder launch discovers tools in the bundled runtime, Homebrew, common user binary directories, and the installed Codex and Docker apps. Use **CLI folder** for another installation, then quit and reopen Studio. Credentials set only in an interactive shell belong to that shell's environment. The web UI shows the backend's discovered harnesses.

The default profile lives under `~/Library/Application Support/Dev Studio/Profile`. Its wrapping key lives in the login Keychain under service `com.devstudio.desktop.profile-key`, with the canonical profile path as the account. The launcher passes 32 bytes to the backend over the child's private standard input pipe. The Keychain item is required when restoring encrypted secrets. Use the launcher to reopen a Keychain-backed profile. File-key source installations retain their original key handling.

Quit the app before replacing it during an upgrade. An owner requests D0 shutdown and stays open if the controller has active work. An attached launcher can quit independently. The app checks the instance after a wake or reopen. **Open log** locates diagnostics inside the profile.

## Build

Use an Apple silicon Mac with Xcode command line tools, npm and a self-contained Darwin arm64 Node distribution. Install the locked dependencies with `npm ci`. The builder rejects Node executables linked to external Homebrew libraries. Set `MACOS_NODE_BIN` and `MACOS_NODE_LICENSE` to select another official distribution.

```sh
apps/desktop-macos/build.sh development
DEVELOPER_ID_APPLICATION="Developer ID Application: …" apps/desktop-macos/build.sh signed
```

Development uses an ad-hoc signature. The signed mode uses Developer ID without contacting a timestamp or notarization service and is for local qualification. The output directory defaults to `dist/macos` and holds a signed app and a drag-install DMG. Use an absolute `MACOS_OUTPUT_DIR` for a separate build. Set `MACOS_APP_VERSION` for a numeric release or test upgrade.

For external distribution, use the release mode on the signing machine. It timestamps the signatures, submits the finished image to Apple, waits for notarization, staples the ticket and checks Gatekeeper. A ready-to-use notarytool Keychain profile and authorized signing keys are required. Add `MACOS_BUILD_PKG=1` and `DEVELOPER_ID_INSTALLER` to also produce a signed Installer package for system-wide installs. [Apple notarization workflow](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)

```sh
DEVELOPER_ID_APPLICATION="Developer ID Application: …" NOTARY_PROFILE=studio-release \
  apps/desktop-macos/build.sh release
```

## Qualification

Run `node --import tsx --test tests/macos-host.test.ts` for path, credential reference, hosted selection and encryption checks. Build two images with the same Developer ID Application and different bundle versions. On a logged-in Mac with an unlocked Keychain, run the packaged smoke test.

```sh
python3 apps/desktop-macos/smoke.py /path/to/initial.dmg /path/to/upgrade.dmg
```

The smoke test mounts both images read-only, copies the app to a disposable Applications directory, launches through LaunchServices with Finder's minimal PATH, and registers a folder with spaces and non-ASCII text. It suspends/resumes the owned backend, reopens the UI, verifies shutdown and checks that encrypted secrets and evidence survive replacement by the newer bundle. It removes only its own temporary profile and associated Keychain item. Qualify physical sleep/wake and a fresh macOS user login separately on the release machine. Verify the notarized download with quarantine enabled before external distribution.

Set `DEVSTUDIO_RELEASE_JOURNEY=1` to include Chromium and bundled CLI tests. Make Playwright and its Chromium binary available to Node in the QA checkout. The additional scenario uses only the disposable installation. It deliberately terminates that launcher and controller after a fixture edit, then reopens the profile to verify lease fencing, checkpoint recovery and the previous cancellation. See the [deployment qualification record](../../docs/deployment-qualification.md) for results.
