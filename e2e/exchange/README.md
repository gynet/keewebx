# Multi-machine storage trials

Silver runs two browser pairs, two browser-to-SQLite pairs and groups of
three and four editors on independent Actions machines. The browser pairs
exchange only artifacts and exercise both directions between ARM64 Chromium
and x64 Firefox, taking turns as the editor that merges. Two optional pairs
connect local Chromium profiles to Firefox on x64 and ARM64 Linux runners.
The editors share a synthetic KDBX baseline. Each profile owns its own
file, queue and IndexedDB history. The pair build replaces the delivery
callback. This trial tests the application across machines using GitHub
as a file intermediary. It does not exercise direct device connectivity.

## Browser to headless storage

Chromium on x64 sends to Bun on ARM64. Firefox on ARM64 sends to Bun on
x64. Each receiver keeps a single temporary session, opens SQLite per
request and returns application confirmations. The receiver discards the
first reply. For the second version a separate SQLite writer exits abruptly
after commit. Each time the browser restarts, the pending task must finish
with one lookup and a new confirmation. The receiver checks that the local
receipt and database bytes stay unchanged during recovery.

The third version must arrive normally. Another browser restart checks the
saved receipts and empty queue. Both sides compare the three version IDs.
The receiver compares every export with the original bytes and uses
KeePassXC to check the titles. The session stays alive across writer exits.
This test does not cover a device reboot or a power outage.

After `bun run build:e2e:pair`, run
`bun --no-install e2e/exchange/local.ts headless` from the repository root.
Install `keepassxc-cli` on PATH or set `KEEWEBX_KEEPASSXC_CLI` for the
independent reader. Actions always requires this check.

## Native CLI pairing

Run `bun run build` and `(cd companions/headless && bun run build:native)`.
Set `KEEWEBX_HEADLESS_EXECUTABLE` to the absolute path of the resulting
`companions/headless/dist/keewebx-headless`, then run
`bunx playwright test -c e2e/exchange/cli-pair.config.ts`. The browser
imports a new invitation file using the regular Mesh UI. The trial uses
live discovery and compares the two codes before confirming. The first
`start` process stays online after pairing. The test checks an empty store,
explicitly shares a synthetic vault and verifies its encrypted snapshot.
A second `start` reconnects without another invitation or a duplicate write.
Finally, `unpair` forgets the peer and retains the verified snapshot.

Choose **recovery** in the **KeeWebX Headless** workflow to run this test
on macOS and Linux with an additional 50-second pause of the CLI process.
The browser must show the disconnect, retain the last receipt, reconnect
automatically and verify the same backup before saving the next edit.
Only the test process pauses. The host stays awake.

## Live discovery and SQLite delivery

Run the following from the repository root with Chromium installed for
Playwright, or set `KEEWEBX_CHROMIUM_EXECUTABLE` to a local Chrome binary.

```sh
bun run build
bunx playwright test -c e2e/exchange/inbox.config.ts
```

This opt-in trial uses two browser processes on one machine and the app's
default discovery services. A synthetic pairing and vault membership are
provided up front. The editor selects the storage destination in KeeWebX Mesh
and saves three edits offline. The receiver runs the shared batch handler
in headless Chromium. The host uses the [inbox client](../../companions/headless/STORAGE.md#persistent-storage-worker)
to start the bundled CLI's `inbox` command in a separate Bun process.
The worker keeps the SQLite store open across batches.
Only local storage calls cross this process boundary.

The receiver stops after the first commit, before confirming it. The editor
reloads, the receiver reopens its profile and a new CLI process opens the
same store. The trial checks that the oldest version arrived first, then
recovers its receipt without a second upload and delivers the two missing
versions. The editor saves two more edits in quick succession. After
reload, all five receipts must be present, the history must be ordered
and the stored head must match the editor. It requires live discovery and uses
direct connections. It does not test pairing, a relay or unattended discovery
without a browser host.

## Live catalog recovery

Run `bun run build` followed by `bunx playwright test -c e2e/exchange/catalog-live.config.ts`.
The two trials use the default discovery services and direct connections
between separate Chromium processes on a single host. They use synthetic
data and leave traces, screenshots and video disabled.

1. Three profiles exchange a catalog. After a lost confirmation, reopening
   both profiles must send no duplicate events. The receiver repairs an
   incomplete local edit. A second interruption after one ancestor has been
   saved must leave only one version to fetch. An unrelated branch stays on
   the sender. After concurrent changes and a withdrawal, the original
   editor closes. A third profile recovers the four current copies and the
   withdrawal from the remaining peer. Local removal survives a restart.
2. Two editors pair using an invitation file in the app. Pairing leaves
   the catalog unchanged. The owner invites the second editor from **Shared
   history catalog**. After approval, both editors reload and finish setup
   from settings. A fixture supplies local KDBX versions with a gap on the
   receiving device. The owner opens **Local version history**
   and chooses **Share branch history**. Both editors then start **Repair
   version history** under **Paired devices**. The receiver must restore three
   missing versions on the first run and zero on the second. Unlocking the
   vault again must preserve the current edit and show one complete branch.

See [the editor recovery steps](../../docs/kdbx-round-trip.md#can-another-editor-help-restore-missing-versions)
for branch selection, interrupted sharing and later saves.

## Concurrent editing

Each group uses a separate runner per editor. One editor saves the common
baseline. All participants check that their commit and baseline agree before
editing the same entry offline. Each writes a different title, then imports
all other branches. The first restart checks that each participant still
has its own primary file and all concurrent branches.

Editor zero reviews and merges one branch at a time. The last editor
receives the second merge before its parent. It must keep its own file
and queue, offer no premature merge, and still report the gap after restart.
It then reads the missing parent once. Replaying the same history must
read no payloads. All other followers import the results in order.

Each follower adopts the final version and restarts again. All
participants check the same ordered IDs, a single tip, six or eight stored
versions, no duplicate imports and the individual titles in the final file's
history. These groups exchange immutable snapshots without acknowledging
pending uploads. The two-editor tests exercise delivery and receipts.

The runners exchange one-day artifacts named by run, attempt, group size,
editor and stage. A group requires simultaneous runners. Rerun the whole
workflow if a peer fails so that everyone uses the same attempt.

## Optional cloud transport

For each optional pair, the host publishes fixture JSON to a temporary, data-only
branch named `ci/storage-input-RUN-ATTEMPT-PAIR`. The read-only runner returns
one-day Actions artifacts. Both are visible in a public repository. Use
only the built-in disposable fixture. Never supply a user file or profile.

## Include the optional cloud peers

1. Use the same checkout on both hosts. Install the workspace dependencies,
   Chromium and KeePassXC CLI locally. Run `bun run build:e2e:pair`.
2. In **KeeWebX Storage E2E**, choose **Run workflow** on the branch matching
   your checkout. Select `silver` or `all` and enable `cloud`.
   Use the run ID and attempt number. The host needs
   Git push access to the fixture branch, GitHub CLI and unzip for downloads.
3. Start the host from the repository root while the runner is building.

```sh
export EXCHANGE_SIDE=host EXCHANGE_REPO=owner/repository
export EXCHANGE_RUN=RUN_ID EXCHANGE_ATTEMPT=1 KEEWEBX_E2E_PORT=39581
EXCHANGE_PAIR=x64 node node_modules/@playwright/test/cli.js test -c e2e/exchange/playwright.config.ts &
first=$!
EXCHANGE_PAIR=arm64 KEEWEBX_E2E_PORT=39583 node node_modules/@playwright/test/cli.js test -c e2e/exchange/playwright.config.ts &
second=$!
result=0
wait "$first" || result=1
wait "$second" || result=1
test "$result" = 0
```

Where the host uses an external Actions artifact downloader, set
`EXCHANGE_REPLIES` to a fresh directory. While the jobs run, use that downloader
to unpack completed runner artifacts from this run and attempt into the
directory, preserving the JSON filenames. Publish each complete file by
rename. The host still sends its inputs via Git. The Actions-only pairs need
no external downloader.

Each side verifies the source commit and uses fresh browser profiles.
Each delivery must start online. Both sides restart their editor and inbox
processes and check the stored files, the receipt for each version they
authored, and the absence of extra receipts. They then compare the four
revision IDs in order, back up the history and open every exported file.
Compare both test results. Remove only the temporary input branch for this
attempt after verifying its tip matches the local `inputs` checkout in the
test output. No runnable files or browser profiles are exchanged.

## Local preflight

Run `bun run test:e2e:silver` from the repository root. This builds the
client and checks every Playwright report and reopened history digest.
It requires no Actions run. To isolate a scenario after the build, run
`bun --no-install e2e/exchange/local.ts` with `3` or `4` for that many
editors, or without arguments for the two directions of the pair test.

For manual debugging with an existing pair build, use the following setup.

Set `EXCHANGE_LOCAL` to the same fresh empty directory for both processes.
Run `node node_modules/@playwright/test/cli.js test -c e2e/exchange/playwright.config.ts` twice with distinct local ports, one using
`EXCHANGE_SIDE=host` and the other `EXCHANGE_SIDE=runner`. This mode
needs both browsers on one machine and performs no GitHub operations.
Set `EXCHANGE_PAIR=reverse` on both processes for the opposite direction.
This checks the scenario independently from the inter-host file exchange.
