# Two-host storage trial

Run Chromium on one host and Firefox on an independent Actions runner. Run two such pairs in parallel, one per Linux architecture. A third pair uses two additional Actions runners (ARM64 Chromium and x64 Firefox) and exchanges only artifacts.
The editors share a synthetic KDBX baseline. Each profile owns its own
file, queue and IndexedDB history. The pair build replaces the delivery
callback. This trial tests the application across machines using GitHub
as a file intermediary. It does not exercise direct device connectivity.

The host publishes only generated fixture JSON to a temporary, data-only
branch named `ci/storage-input-RUN-ATTEMPT-PAIR`. The read-only runner returns
one-day Actions artifacts. Both are visible in a public repository. Use
only the built-in disposable fixture. Never supply a user file or profile.

## Run both halves

1. Use the same checkout on both hosts. Install the workspace dependencies,
   Chromium and KeePassXC CLI locally. Run `bun run build:e2e:pair`.
2. Push the test code to `ci/storage-exchange`. Use the ID and attempt
   of the resulting **Two-host storage exchange** run. The host needs
   Git push access to the fixture branch and GitHub CLI artifact downloads.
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
rename. The host still sends its inputs via Git. The Actions-only pair needs
no external downloader.

Each side verifies the source commit and uses fresh browser profiles.
Compare both test results. Remove only the temporary input branch for this
attempt after verifying its tip matches the local `inputs` checkout in the
test output. No runnable files or browser profiles are exchanged.

## Local preflight

Set `EXCHANGE_LOCAL` to the same fresh empty directory for both processes.
Run `node node_modules/@playwright/test/cli.js test -c e2e/exchange/playwright.config.ts` twice with distinct local ports, one using
`EXCHANGE_SIDE=host` and the other `EXCHANGE_SIDE=runner`. This mode
needs both browsers on one machine and performs no GitHub operations.
It checks the scenario independently from the inter-host file exchange.
