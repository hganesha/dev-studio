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
