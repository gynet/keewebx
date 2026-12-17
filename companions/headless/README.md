# Local revision storage

This Bun package implements the shared `RevisionStore` for encrypted snapshots. It runs locally, opens no network ports and holds no vault passwords or device keys.

## Local commands

Run these commands from `companions/headless` after installing the workspace dependencies. Choose a new directory under a trusted parent on a local POSIX filesystem with SQLite locking. The adapter uses SQLite 3.43 or later to check column sizes before loading their contents.

```sh
bun src/cli.ts init "$HOME/.keewebx-revisions"
bun src/cli.ts check "$HOME/.keewebx-revisions"
```

`init` exclusively creates the directory (0700), `revisions.sqlite` and `config.json` (0600). The config records a format version and a random identifier matching the database. Keep both files together. Opening a store rejects symlinks, hard-linked files, unexpected owners and unsafe permissions. An interrupted initialization can leave an incomplete directory. Inspect it before trying a new path.

`check` opens the database read-only, runs SQLite integrity checks and verifies the signatures, IDs and exact ciphertext hashes of the revisions present at scan start. It prints aggregate counts. A successful check cannot establish that history is complete or that the vault will unlock. Exit codes are 0 for success, 1 for a storage failure and 2 for incorrect usage.

## Adapter

Use `openStore(directory)` with the shared `revisionNode` and call `store.close()` in a `finally` block. The caller supplies device authorization and a synchronous guard that throws on revocation. The adapter verifies each incoming snapshot, stores signed metadata and original ciphertext in separate SQLite columns in one immediate transaction, and verifies the committed row on readback. Repeated writes preserve the first row for a vault and revision. A writer blocked for two seconds receives a typed `StorageError` with code `busy`.

The guard runs inside the write transaction. Calls back into the same handle during the guard fail with `busy`, including `close()`. A stored revision can contain up to 8 KiB of metadata and 32 MiB of ciphertext. Oversized records fail verification with `integrity`.

Treat the local account and parent directory as trusted. Do not replace files while a store is open. Keep the directory outside source control. There is no background replication or recovery service in this package.
