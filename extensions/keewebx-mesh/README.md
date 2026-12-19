# Testing KeeWebX Mesh

From the repository root, install dependencies and build the database once.
Rebuild it after changing the database package.

```sh
bun install --frozen-lockfile
bun run --filter @keewebx/db build
bun run test:mesh
```

Pass one or more module names to focus a change. The runner isolates each
file in its own Bun process, prints one result per module and shows the full
output of failures. Counts refer to test files.

```sh
bun run test:mesh versions conflicts
bun run test:mesh headless
bun test extensions/keewebx-mesh/tests/headless-sync.test.ts
```

| Module | What to check |
| --- | --- |
| `pairing` | Invitations, confirmation order, interruption and cancellation |
| `members` | Member selection, enrollment, removal and catalog state |
| `versions` | Revision graph, branch selection, missing parents and resumable transfers |
| `conflicts` | Field and line merges, replay of reviewed notes, saving and reopening a merged file |
| `sync` | Exchange, receipts, live updates and runtime scheduling |
| `headless` | Multi-editor KDBX scenarios, the SQLite receiver, continuous local copies, concurrent writers and backup recovery |

## Adding a case

For a rule with a known input and output, test the module directly. For example,
[`planPublication`](revisions/publication-plan.ts) selects ancestors before
storage runs. [`retainedNoteDecision`](../../core/vault/src/comp/app/note-replay.ts)
checks whether replaying an older edit would undo a reviewed change. The
[invitation controller](network/catalog-invitation.ts) accepts a session so
tests can choose the order of events. Register new files in
[`scripts/test-mesh.ts`](../../scripts/test-mesh.ts). A [coverage check](../../scripts/tests/test-mesh.test.ts)
checks the file list for this extension and the shared sync package.

For a sequence of user actions, start with [the multi-editor scenarios](tests/headless-sync.test.ts).
Each editor begins with an independent copy of one KDBX file and its own
peer records. Each exchange reopens the saved bytes and runs the app's vault
host, exchange protocol and merge code. Tests can deliver a message, drop a
receipt, choose a conflict resolution and read the final database directly.
The editor shell, storage and message queue run in memory. These cases
start after pairing and require no browser or discovery service.

The [inbox test](../../companions/headless/tests/inbox-kdbx.test.ts) writes real
KDBX snapshots through a separate Bun process. It restarts the worker, repeats
a delivery, restores both a single tip and a fork from backups, then opens the
exported files and compares their contents and history.

Use [browser tests](../../e2e/exchange/README.md) for file selection, settings,
IndexedDB transactions, discovery and the connection between actual clients.
The [history recovery guide](../../docs/kdbx-round-trip.md#can-another-editor-help-restore-missing-versions)
describes the steps an editor sees in the app.
