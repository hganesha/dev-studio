---
name: testing-browser
description: Browser acceptance testing procedure for Dev Studio tasks that add or change user journeys in a web UI. Writes repository-owned Playwright tests that drive the real app from known seeded state through its critical journeys, makes them fail on an ordinary UI regression, and keeps the results with a trace or screenshot tied to the tested revision. Use when a task brief names testing.browser, or asks for end-to-end, browser or user-journey tests. Not for unit tests of components in isolation, and not for visual design work (use ui.design).
---
# Browser testing

Prove that the journeys users depend on work in a real browser, with tests that live in the repository and fail when
the journey breaks. The finished change is the tests, the seeded state they start from, and the command that runs them;
the results, traces and screenshots are how a reviewer checks them.

## Ground rules

- **Stay in scope.** Change only files inside the brief's writable scope.
- **The repository's tests are the oracle.** Write Playwright tests in the project's own test layout and run them with
  its own command. Use the Playwright version the project pins, or the one the environment provides.
- **Start from known state.** Every test seeds or resets the data it needs. No test depends on another test, on the
  order tests run in, or on an external service.
- **Assert what a user sees.** Find elements by role, label or visible text, not by CSS structure. Wait on visible
  outcomes, never on fixed sleeps.
- **Leave this skill alone.** Its directory is staged by Studio, read-only, and not part of your change.

## Procedure

1. **Name the critical journeys.** From the brief and the app, list the few journeys that matter most (for example sign
   in, create the main record, find it again, change it, see an error and recover). For each: the starting state, the
   steps, and the visible outcome that means success.
2. **Find how the app starts.** Locate the build and serve commands and any existing Playwright config. Serve the app
   from a local build over HTTP; configure `webServer` so the test command starts it.
3. **Seed state.** Add or reuse fixtures that put the app in each journey's starting state: a seeded database, a mock
   API route, or a fixture file. Make seeding part of the test run.
4. **Write one test per journey,** plus the failure path users will meet most often. Each test ends by asserting the
   visible outcome, not just that a page loaded.
5. **Prove the tests can fail.** Break the journey on purpose with an ordinary change (hide the primary button, change a
   label, return an error from the API) and confirm the right test fails with a clear message. Then restore it. Say in
   your hand-off what you broke and which test caught it.
6. **Keep evidence.** Configure a trace or screenshot on failure, and a screenshot of each journey's final state. Save
   them where the brief says, or else under `test-results/` inside the writable scope.
7. **Check and hand off.** Run the brief's verification command from a clean checkout. Then reply with: the journeys and
   their tests, the seeded state, the browser and Playwright version used, the deliberate regression and its result,
   and where the traces and screenshots are.

## Acceptance

- [ ] Each critical journey has a test that starts from seeded state and asserts the visible outcome.
- [ ] A deliberate ordinary UI regression makes the suite fail.
- [ ] The tests pass on a fresh checkout through the brief's verification command.
- [ ] Results name the browser and the tested revision, with a trace or screenshot.
- [ ] Every change is inside the writable scope.
