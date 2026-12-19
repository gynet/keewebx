# E2E Tests

End-to-end tests using [Playwright](https://playwright.dev/) and Safari WebDriver.

## Run

```bash
bun run test:e2e          # Run all E2E tests (headless)
bunx playwright test --ui # Interactive UI mode
bunx playwright test --list  # List all discovered tests
```

## Storage E2E tiers

Each command selects one suite. Run them one at a time in a single checkout
because the builds share output directories. CI uses independent machines.

| Tier | Local command | Coverage | Suggested use |
| --- | --- | --- | --- |
| Smoke | `bun run test:e2e:smoke` | Catalog checks and the 12 focused queue scenarios in both browsers, using the regular client | Quick feedback on changes |
| Bronze | `bun run test:e2e:bronze` | 13 simulated delivery and export scenarios plus interrupted storage recovery, each in both browser directions | Before merging storage changes |
| Silver | `bun run test:e2e:silver` | [Storage exchange](exchange/README.md) in both directions, three and four concurrent editors, and delivery from both browsers to SQLite | Longer integration runs |

All tiers require Chromium and Firefox. Bronze and Silver also need
`keepassxc-cli` on PATH or in `KEEWEBX_KEEPASSXC_CLI`. Local Silver
launches isolated processes and exchanges files in a temporary directory.
Record this as a local rehearsal. The matching Silver jobs on Actions run on
separate machines. Both use synthetic data and a test delivery callback.

The **Storage E2E** workflow runs all three tiers on pushes to
`ci/storage-exchange`. Smoke uses one job and Bronze uses three. Silver
uses four jobs for browser pairs, four for browser-to-SQLite delivery,
seven for concurrent editors, two for
[live discovery](exchange/README.md#live-catalog-recovery) and two for
[Compose upgrades and recovery](../companions/headless/README.md#exercise-a-container-upgrade).
Each live job uses independent Chrome processes on one runner with a stock
build. The local Silver command skips live discovery and Compose. To include two additional
cloud peers, follow the [cloud instructions](exchange/README.md).

Manual dispatch accepts `smoke`, `bronze`, `silver` or `all`. The daily
06:37 UTC GitHub schedule runs all 23 unattended jobs when the workflow is
on the default branch. Scheduled runs never wait for a cloud peer. Keep
the wider **Storage platforms** matrix and physical device trials separate
from these results.

## Interrupted storage recovery

Run `bun run test:e2e:recovery` for this part of Bronze alone. The regular
client saves two revisions offline. A separate SQLite writer exits abruptly
after committing the first revision. The test reads back its bytes and local
receipt in new processes. After restarting twice, the editor must have
confirmed only the first revision, with no repeated upload or write.

The receiving browser fixture stays open and supplies the protocol receipt.
The local receipt is independent evidence of persistence. This test does
not cover a standalone receiver or a host losing power.

## Two simulated devices

Install both Playwright Chromium and Firefox. From the repository root run
`bun run test:e2e:pair`. The command checks package boundaries, builds the
database, type-checks the suite and builds a separate client in `tmp/pair`.
It starts a loopback server, runs each scenario in both directions with no
automatic retries, then closes the browser processes. Each test has two
temporary disk profiles. Restarts within a test reuse those profiles.

For a test-only change, reuse that build. Rebuild after changing client code,
the local delivery adapter or the shared upload fixture.

```sh
bun run build:e2e:pair
bunx playwright test -c e2e/offline/pair.config.ts delivery.spec.ts --workers=1
bunx playwright test -c e2e/offline/pair.config.ts --project=firefox
```

The project selects the first editor. Its peer uses the other engine.
Set `KEEWEBX_E2E_PORT` to change port 8085. The usual
`KEEWEBX_CHROMIUM_EXECUTABLE` and `KEEWEBX_FIREFOX_EXECUTABLE` overrides
also apply to restarted processes.

To reproduce an individual CI job after `bun run build:e2e:pair`, choose
one command below. Each job needs both browsers. The controls job also
uses `keepassxc-cli` to check six synthetic exports independently.
Set `KEEWEBX_KEEPASSXC_CLI` to override its executable path.

```sh
bun --no-install e2e/pair/ci.ts delivery
bun --no-install e2e/pair/ci.ts history
bun --no-install e2e/pair/ci.ts controls
```

The jobs cover delivery (8 tests), catalog and conflict (10), and tabs,
stop and removal (8). Each scenario must pass once per direction without
skips or retries. Playwright writes `test-results/pair-<job>/report.json`.
Keep the file and case counts in `e2e/pair/ci.ts` current when adding tests.

| Scenario | What the test checks |
| --- | --- |
| Delivery | Offline save, cold start, reconnect, lost and duplicate replies, per-vault counts and independent readback |
| Catalog | Empty and partial histories, repeated reads, the 1,024-row limit and rejection of an oversized union |
| Conflict | Concurrent edits, cancellation, explicit selection, adoption and convergence after restart |
| Tabs | Single-editor UI, a competing local writer, a recoverable file and one committed edit |
| Stop and removal | Per-vault stop, an unaffected second vault, local removal, interrupted list updates and an independent file |

The test build replaces the delivery callback at the outbox observer.
Startup, online events, local saves, scheduling, queue transactions and
receipt handling run in the client. A Playwright callback carries synthetic
copies to a separate IndexedDB store. Tests control the delivery order for
the interrupted reply, invoke history completion and simulate the second
writer through the local save adapter. The regular client build has no
callback. Keep these results separate from actual device and storage tests.

## Focused queue checks

With Bun and Playwright's Chromium and Firefox installed, run `bun run test:e2e:queue`
from the repository root. This builds the app once, checks the catalog limits,
then runs the cases tagged `@queue-smoke` on both engines. Each browser has
one worker and its own temporary profiles. Neither project retries a failure.
Use `KEEWEBX_E2E_PORT` to override the local server port (8085).

For changes to the tests alone, reuse the current production build. Run the
commands separately so both checks use the same assets and port in turn.

```sh
bunx playwright test -c e2e/offline/queue.config.ts --grep @queue-smoke
KEEWEBX_E2E_MIXED_BROWSERS=1 bunx playwright test -c e2e/offline/queue.config.ts 'next-queue-restart(-delivery)?\.spec\.ts$'
```

The first command covers duplicate saves, missing parents, late confirmations,
two-tab contention, branch convergence, stopping a queue and retrying removal.
Add `--workers=1` to serialize the same checks on a smaller computer.
The second command restarts the browser processes with Chromium and Firefox
in both roles. It includes an interrupted confirmation, an offline fork and
an interrupted recent-list update. Both commands use synthetic files and
local fixtures. Run the broader suites below before release. Record actual
device delivery and confirmation separately.

For changes to local scheduling, also run the queue observer, status and
lock tests. These use synthetic IndexedDB rows and control when each
attempt can proceed.

```sh
bun test extensions/keewebx-mesh/tests/revision-resume.test.ts
bunx playwright test -c e2e/offline/queue.config.ts 'next-queue-(resume|report|schedule)\.spec\.ts$'
```

During a retry delay, another destination or a local history repair can
use the vault. The same destination must wait across tabs. Each attempt
reacquires the vault and reads the current queue. The tests also exercise
cancellation with Web Locks unavailable, where ordering is local to a page.

Run the editor and storage fixture together to check late results.

```sh
bunx playwright test -c e2e/offline/queue.config.ts next-queue-inflight.spec.ts
```

The storage tab holds the reply while the editor saves another version,
stops the queue or removes its browser copy. These checks include the
lookup before a write, the first write and a retry after losing the first
confirmation. They count writes and inspect both stores before and after
reopening the editor.

## Local version history

Run the branch and recovery tests from the repository root with Bun and
Playwright's Chromium and Firefox installed. The SQLite test also needs a
local POSIX temporary directory with file locking and directory fsync support.

```sh
bunx playwright test --project=chromium --project=firefox --workers=1 \
  next-queue-forks.spec.ts next-queue-parallel.spec.ts \
  next-queue-sqlite.spec.ts next-state-commit.spec.ts \
  next-queue-commit.spec.ts next-queue-report.spec.ts
```

The tests open synthetic files in independent browser profiles. The fixture
supplies storage destinations and moves immutable versions between profiles.
Each editor keeps its own active file, queue and confirmation state. The SQLite
case stages versions in temporary stores and runs the local CLI in separate
processes. It checks that `repair` adds only a missing common ancestor while
`complete` keeps both editors' branches. Copying a version must leave pending
uploads unconfirmed.

When a browser still holds the common version, open **Local version history**
and choose **Use branch** next to the desired descendant. Check its identifier
before confirming. Cancelling must leave the file, history and queue unchanged.
Adopting a branch reuses its saved bytes. After reopening, **Review branches**
can merge the other branch into a new version. The tests check parent IDs,
saved bytes and queue entries after reopening. Device delivery and confirmation
require separate end-to-end checks.

If two editors independently merged the same branches, use **Compare merge
results**. Matching decisions can become parents of the next edit. After both
editors continue, one editor may save several times before the other saves
again. The test reopens both copies and checks that the editor can still
review their latest changes when the two nearest common versions are
equivalent. Cancelling preserves both local copies. Confirming the field
choices creates one version whose parents are the two latest edits.

For a stopped queue, the two-tab test checks that an older copy cannot replace
a newer saved file. Reopening the latest file allows a local save with no
new uploads. The report tests also interrupt channel creation during
subscription and commit, and check that each local listener receives one
update for the relevant change.

### Cross-tab saves and removal

Run these cases against a local build with synthetic files.

```sh
bunx playwright test --project=chromium --project=firefox --workers=1 \
  next-queue-settings.spec.ts next-queue-linked.spec.ts \
  next-queue-removal.spec.ts next-queue-conflicts.spec.ts \
  next-local-removal.spec.ts next-queue-report.spec.ts
```

One full editor can run per browser profile. The second tab uses the same
IndexedDB adapters to change the browser copy while the first tab stays
open. The tests check the visible status and read back the committed rows.
The Chromium file tests substitute a local picker and keep the test file in
the browser's origin-private file system. Firefox skips those picker cases.

- **Stop syncing this vault** clears pending tasks and confirmations.
  It keeps the current file, local history, conflict copies and any file link.
- **Remove from this browser** clears the browser copy and associated records.
  A failed link cleanup or recent-list write can be retried from the same
  screen. The retry runs only the unfinished steps. The original linked
  file stays on disk. For a browser copy with a valid opening date, a pending
  list update also survives a browser restart. A replacement file cancels
  that retry. Eviction alone never creates a removal notice.
- An editor still open after removal warns that the browser copy is missing.
  Unsaved edits stay available for export. A stale save cannot recreate
  the removed file. If only the primary bytes change, check that old
  confirmations and outdated review actions disappear.
- A rolled-back transaction must not refresh the report or wake the queue.
  A committed removal refreshes the report, version list and conflict copies
  without starting an upload.

## iOS Simulator

The **Storage platforms** workflow runs a local-copy scenario on a fresh
iPhone simulator. After building the app, run it on a Mac with
`IOS_SCENARIO=storage MODEL='iPhone 16' IOS=latest bash e2e/ios/run.sh`.
It supplies a synthetic file to the import handler, simulates an offline
event and checks that the edited copy survives a reload. It cancels removal
once, confirms it on the second attempt, then reopens the original file.
File selection and confirmation responses are scripted. The four checkpoints
are logged in the job. This workflow does not upload screenshots or video.

From **Actions → iOS Simulator → Run workflow**, select the ref, iPhone and
iOS version. The workflow runs only on demand. It builds the selected source,
runs the KDBX checks and serves the resulting app on loopback. Safari WebDriver
targets a new Apple simulator by UDID and checks the Demo list, GitHub entry,
lock screen and KeeWebX Mesh controls. It checks that the private network is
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

## KeeWebX Mesh over TURN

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

### Test an extracted web release

Install the [development dependencies](../README.md#development), Playwright browsers and KeePassXC CLI. Extract a `keewebx-new` release archive. From the repository root, point the test at the directory containing both `WEB-PACKAGE.json` and `index.html`.

```sh
export KEEWEBX_RELEASE_DIR=/path/to/keewebx-new-v0.4.19
KEEWEBX_KEEPASSXC_CLI="$(command -v keepassxc-cli)" || exit 1
export KEEWEBX_KEEPASSXC_CLI
KEEWEBX_RELEASE_HTTP=0 bunx playwright test -c e2e/offline/roundtrip.config.ts --project=firefox
KEEWEBX_RELEASE_HTTP=1 bunx playwright test -c e2e/offline/roundtrip.config.ts
```

The first run opens the extracted file offline in Firefox. The second starts a local server on port 8085 (override with `KEEWEBX_E2E_PORT`) and runs Chromium and Firefox. Both use the extracted files without rebuilding. Each browser runs the [round trip](../docs/kdbx-round-trip.md#what-the-automated-check-covers) once per KDBX version, for two offline cases and four hosted cases per archive. Repeat with a separate directory for each archive. Record any restrictions on opening local files separately from the hosted results.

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
