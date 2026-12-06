# Native hybrid workers

Use an authenticated hybrid controller with one runner identity per machine and a dedicated OS account. Only accept trusted projects on these hosts. Native builds can read files accessible to that account and make outbound connections. Use the hosted pilot's Linux Docker workers for isolated jobs. The desktop browser OS does not determine the build target.

## Xcode on Apple silicon

Install Xcode, select the active developer directory and complete license and first-launch setup as the worker account. Install the iOS Simulator SDK and at least one available simulator. Run the following from the checkout after installing the locked dependencies.

```sh
npm run runner -- --once --dry-run --id mac-01 --pool apple
npm run runner -- --api https://studio.example.com/api --id mac-01 --pool apple --jobs --runtime native --token-file /private/path/runner.token
```

Inspect the probe output for the selected Swift and Xcode versions, the simulator SDK, and a positive `capacity.iosSimulators`. Only unique, available, shut-down iOS devices count. Restart the daemon after changing Xcode or simulator inventory. The scheduler reserves a slot for each active Xcode build in addition to its CPU and memory. The count limits concurrency. A test invoking a simulator must still select its own device and shut it down afterwards.

In the desktop plan review choose the registered Mac and native execution. Approve the target and dispatch the Swift package. Linux workers are incompatible. To repeat the local acceptance check on a Mac, run `DEVSTUDIO_TEST_XCODE=1 node --import tsx --test tests/native-workers.test.ts`. It starts a separate authenticated daemon, submits the Studio approval and dispatch API calls and builds a real Swift package. The operator's Windows browser remains a separate cross-machine check.

## Native Windows x64

This extension needs qualification on a real Windows 11 machine before production use. Keep the Studio desktop running in its existing desktop profile. Run the separate worker with Windows Node.js under a dedicated, non-administrator local account. WSL advertises Linux and cannot qualify for this target.

Install Git for Windows, x64 Node.js, Visual Studio Build Tools with MSBuild, a Windows SDK, and the .NET Framework 4.8 developer pack. Use a local NTFS checkout and private local temp directory. Keep build tools and the runner token outside project directories. Limit token-file access to the worker and SYSTEM using the Windows Security tab. Avoid network shares, reparse links, mapped drives and writable PATH entries belonging to other accounts.

From PowerShell in the installed checkout, run the following qualification and enrollment commands.

    $env:DEVSTUDIO_TEST_WIN32 = "1"
    node --import tsx --test tests/windows-job.test.ts tests/native-workers.test.ts
    npm.cmd run runner -- --once --dry-run --pool windows --id win-01
    npm.cmd run runner -- --api https://studio.example.com/api --pool windows --id win-01 --jobs --runtime native --token-file C:\StudioSecrets\runner.token

The worker builds its small Job Object launcher from the checked-in C# source using the local .NET Framework compiler. Enrollment fails if the worker cannot restrict its temporary ACLs, launch a low-integrity process, block a source write, allow private output, or terminate a background child. A read-only job repeats the integrity and write checks in its actual workspace. The worker drops the inherited account environment and runs verification commands as Windows PowerShell scripts. Use explicit PowerShell syntax for checks on this target. MSBuild discovery uses vswhere or the service account's PATH and requires v4.8 reference assemblies. Executable resolution accepts .exe files and npm command shims whose JavaScript entry point can be launched directly with Node.

The real Windows tests exercise an authenticated, independently started worker, .NET Framework compilation and execution, denied source writes, allowed output and cancellation of a live child tree. Repeat dispatch from the Mac UI with the Windows target pinned. Inspect the resulting change set and confirm only the intended edit was collected, then cancel a second run and verify that no build child remains. The platform tests on a Mac cover input validation, quoting, capability rejection and fixture preparation only. Low integrity addresses write access. Use a disposable worker VM if project code must also be prevented from reading other account files or reaching the network.
