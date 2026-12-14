# App core CI

The `e2e-new-interface-core` job runs `core/next-*.spec.ts` in Chromium and Firefox
against one production build. The `e2e-classic-upgrade` job checks the offline
shell and verifies an in-place upgrade from the pinned Classic release.

Run either project after building:

```bash
bunx playwright test --config e2e/core-ci.playwright.config.ts --project=new-chromium
```

Omit `--project` to run both browsers. The static server owns port 8112 (override with
`KEEWEBX_E2E_PORT`); an occupied port fails rather than reusing an unknown server.
The runner is headless, uses one worker and zero retries, and never opens a report.
CI uploads HTML and JSON results from `playwright-report/core-ci/` plus failure
traces, videos, and screenshots from `e2e/test-results-core-ci/`, even on failure.

Firefox discovers the same tests. Individual tests explain exclusions for native
clipboard permissions, CDP touch injection, and CDP virtual authenticators; these
cases execute in Chromium. Missing build assets and unsuccessful actions must
fail, rather than becoming dynamic skips. Product regressions remain failing
until their implementation is fixed; do not add failure-based exclusions.

## Firefox to mobile WebKit

To repeat the first-sync test across engines, install Firefox and WebKit and use the
same build as core CI. The test changes the original vault while the downloaded
copy awaits unlock, then checks edits in both directions.

```bash
bunx playwright test --config e2e/sync-webkit.playwright.config.ts
```

Discovery stays in memory. The test starts a local STUN responder on an ephemeral
UDP port at `127.0.0.1` so the browsers can connect even when mDNS is unavailable.
The temporary Firefox profile allows loopback ICE candidates. Both browsers keep
host address masking enabled and exchange encrypted KDBX files over real WebRTC.
Mobile WebKit emulation does not cover physical iPhone behavior.
