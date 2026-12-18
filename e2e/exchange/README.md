# Two-host storage trial

Silver runs two independent pairs of Actions machines by default. They
exchange only artifacts and exercise both directions between ARM64 Chromium
and x64 Firefox, taking turns as the editor that merges. Two optional pairs
connect local Chromium profiles to Firefox on x64 and ARM64 Linux runners.
The editors share a synthetic KDBX baseline. Each profile owns its own
file, queue and IndexedDB history. The pair build replaces the delivery
callback. This trial tests the application across machines using GitHub
as a file intermediary. It does not exercise direct device connectivity.

The host publishes only generated fixture JSON to a temporary, data-only
branch named `ci/storage-input-RUN-ATTEMPT-PAIR`. The read-only runner returns
one-day Actions artifacts. Both are visible in a public repository. Use
only the built-in disposable fixture. Never supply a user file or profile.

## Include the optional cloud peers

1. Use the same checkout on both hosts. Install the workspace dependencies,
   Chromium and KeePassXC CLI locally. Run `bun run build:e2e:pair`.
2. Push the test code to `ci/storage-exchange` with `[cloud-pair]` in the
   tip commit message. For a manual **Storage E2E** run, select `silver` or
   `all` and enable `cloud`. Use the run ID and attempt number. The host needs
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
client, runs both directions and checks both Playwright reports and the
reopened history digests. It requires no Actions run.

For manual debugging with an existing pair build, use the following setup.

Set `EXCHANGE_LOCAL` to the same fresh empty directory for both processes.
Run `node node_modules/@playwright/test/cli.js test -c e2e/exchange/playwright.config.ts` twice with distinct local ports, one using
`EXCHANGE_SIDE=host` and the other `EXCHANGE_SIDE=runner`. This mode
needs both browsers on one machine and performs no GitHub operations.
Set `EXCHANGE_PAIR=reverse` on both processes for the opposite direction.
This checks the scenario independently from the inter-host file exchange.
