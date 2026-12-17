# E2E Tests

End-to-end tests using [Playwright](https://playwright.dev/) and Safari WebDriver.

## Run

```bash
bun run test:e2e          # Run all E2E tests (headless)
bunx playwright test --ui # Interactive UI mode
bunx playwright test --list  # List all discovered tests
```

## iOS Simulator

From **Actions → iOS Simulator → Run workflow**, select the ref, iPhone and
iOS version. The workflow runs only on demand. It builds the selected source,
runs the KDBX checks and serves the resulting app on loopback. Safari WebDriver
targets a new Apple simulator by UDID and checks the Demo list, GitHub entry,
lock screen and Device Sync controls. It checks that the private network is
off by default and that enabling it shows both ways to pair. It stops before
creating an invitation or opening the camera. An unavailable runtime fails the run.
Controls are activated through the DOM after checking visibility, enabled state
and hit testing in Safari. Test native touch gestures separately.

Download `ios-safari-<attempt>` within seven days for the environment, PNGs
and H.264 recording. The public build artifact expires after one day. Only
use the bundled Demo and synthetic fixtures. Logs and recordings are public.

To run on a Mac with Xcode, install a compatible iOS runtime and enable Safari
Remote Automation with `safaridriver --enable`. From the repository root run
`bun install --frozen-lockfile`, `bun run build`, then
`MODEL='iPhone 16' IOS=latest bash e2e/ios/run.sh` with ports 4444 and 8085
available. Use a clean `test-results/ios/` directory for each run. The script
deletes only the simulator it created. This scenario covers Safari on the
simulator. Hardware, network and installed extension behavior need separate tests.

## Device Sync over TURN

With `turnserver` from coturn on your PATH and Playwright's Chromium and Firefox
installed, run the following from the repository root.

```bash
KEEWEBX_NEW_EXTENSION=1 bun run build
bunx playwright test -c e2e/sync-turn.playwright.config.ts
```

The suite runs the built app over HTTP and opens the same HTML directly via
`file://`. Relay tests start a loopback-only coturn server, issue short-lived
credentials to each profile and restrict WebRTC to relay candidates. Tests
check the selected ICE pair and the displayed path, edit a synthetic KDBX
on both devices, verify convergence after an offline edit and stop TURN.

Both browsers cover TURN over UDP and TCP on a static host. A separate test
allows TURN and verifies that a working direct path stays direct. Local HTML
runs over a direct path and TURN over UDP. These tests also check credential
storage, expiry and locking. Full sync journeys check for unexpected external
HTTP requests and API calls. Discovery is simulated. Run with one worker in
CI. No external TURN account is needed.

## Structure

```
e2e/
  core/               Core web app tests (baseURL: localhost:8085)
  client-extension/   Browser extension tests (needs built extension)
    command-client/   Compatible command client tests (separate Playwright config)
    new-interface.playwright.config.ts   Cross-component tests (core + extension)
  fixtures/           HTML test pages for autofill testing
  screenshots/        Failure screenshots (gitignored)
  TEST_PLAN.md        Full test plan with scenario IDs
```

## Add new tests

Create `*.spec.ts` files under `e2e/`. Group by component: `e2e/core/`, `e2e/client-extension/`, etc.

Tests use `baseURL: http://localhost:8085`. Playwright builds the app, then starts `e2e/serve-app.ts` to serve the production assets. Keep this port free so each run tests its own build. Browsers run headlessly and the HTML report never opens automatically.


### Production offline shell

Use Node 22 or newer for the installed build tools. These tests use fresh,
synthetic browser profiles and generated KDBX files; they do not access a live site.

```sh
KEEWEBX_TEST_APP_UPDATES=1 bun run build
bunx playwright test -c e2e/offline/playwright.config.ts
```

Both Chromium and Firefox cover a New-only first visit, a browser-process restart
with browser networking disabled and the origin refusing connections, root and
nested deployment scopes, upgrade from Classic, explicit updates, encrypted vault
retention, unsaved New entry drafts, and rollback after a failed asset fetch.
The test build enables the hosted updater on loopback only. Build without that flag for standalone packaging.
`KEEWEBX_CHROMIUM_EXECUTABLE` and `KEEWEBX_FIREFOX_EXECUTABLE` can select existing
Playwright browser binaries. Set `KEEWEBX_CLASSIC_UPGRADE_DIST` to the extracted v0.4.12 Classic archive to run the upgrade case. No clipboard permissions are requested.

For preview isolation, build the app into a separate namespaced output:

```sh
KEEWEBX_STORAGE_NAMESPACE=offline-preview bun run --cwd core/ui build --output-path "$PWD/.cache/offline/preview"
bunx playwright test -c e2e/offline/preview.config.ts
```

The preview test checks absent worker/manifest artifacts, no service worker registration, independent vault records, and exclusion from the normal offline cache.
`KEEWEBX_PREVIEW_DIST` optionally overrides the preview build directory.

Cache unit tests run with:

```sh
bun test core/ui/tests/sw/shell-cache.test.ts
```

## Record the release journeys

Run the release journeys with a disposable app profile, a fixture vault, and local test servers.

```sh
bun x playwright install chromium firefox
bun run test:e2e:replay
```

The report and recordings are in `.cache/e2e-replay/`. Open the report with `bun x playwright show-report .cache/e2e-replay/report`. Use **Record E2E replays** in GitHub Actions to download the same videos and traces from a selected commit.

The replay configuration selects tests tagged `@release-replay`. For a new journey, start with an observable failure, reproduce it with synthetic data, and assert the successful outcome after the fix. Capture the browser, host type, and build with any debugging notes.
