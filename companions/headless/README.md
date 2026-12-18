# Local revision storage

This Bun package implements the shared `RevisionStore` for encrypted snapshots. It runs locally, opens no network ports and holds no vault passwords or device keys.

## Local commands

Run these commands from `companions/headless` after installing the workspace dependencies. Choose a new directory under a trusted parent on a local POSIX filesystem with SQLite locking, hard links and directory fsync support. The adapter uses SQLite 3.43 or later to check column sizes before loading their contents.

```sh
bun src/cli.ts init "$HOME/.keewebx-revisions"
bun src/cli.ts status "$HOME/.keewebx-revisions"
bun src/cli.ts history "$HOME/.keewebx-revisions"
bun src/cli.ts check "$HOME/.keewebx-revisions"
bun src/cli.ts start "$HOME/.keewebx-revisions"
```

`init` exclusively creates the directory (0700), `revisions.sqlite` and `config.json` (0600). The config records a format version and a random identifier matching the database. Keep both files together. Opening a store rejects symlinks, hard-linked files, unexpected owners and unsafe permissions. Initialization writes and flushes `config.json.pending` before publishing the final name using a same-directory hard link. A competing final name is never overwritten. An interruption may leave an incomplete directory or both names. Preserve the directory for inspection and retry with a fresh destination. Do not use a pending file as a configuration.

`status` reports the number of distinct vaults, stored revisions and total payload bytes in one read-only query. The byte count excludes metadata and SQLite overhead. Use `check` to verify the stored contents.

`history` summarizes the stored revision graph using metadata only. A complete head is the tip of a branch whose ancestors are present. A vault with multiple complete heads counts once as forked. Pending revisions include all descendants of a missing parent. Missing parents count once per vault even if several revisions refer to them. If another connection commits during the scan, the command returns `busy` and you can retry. The output contains aggregate totals only.

For a single vault, the package API `storeVaultHistory(location, vaultId)` returns sorted revision IDs in `heads`, `pending` and `missing`. An empty vault has three empty lists. The same read-only consistency check applies.

`check` opens the database read-only, runs SQLite integrity checks and verifies the signatures, IDs and exact ciphertext hashes of the stored revisions. If another connection commits during verification, both `check` and `recover` return `busy` and withhold the counts. Stop writers and retry. A successful check cannot establish that history is complete or that the vault will unlock. Exit codes are 0 for success, 1 for a storage failure and 2 for incorrect usage.

`start` runs a local read-only monitor in the foreground. It opens the configured store, prints the initial counts, then checks SQLite’s data version once per second. It recounts after another connection commits. Several commits can appear in a single update. Stop it with Ctrl+C or SIGTERM. A storage error ends the monitor with exit code 1. This command does not replicate data or install a system service.

## Separate state and data directories

The original single-directory commands still work. For a new split store, choose two unused directories under existing parents. Keep the same arguments for all subsequent commands.

```sh
bun src/cli.ts init "$HOME/node-state" --data-dir "$HOME/node-data"
bun src/cli.ts check "$HOME/node-state" --data-dir "$HOME/node-data"
```

The state directory holds `config.json`. The data directory holds `revisions.sqlite` and SQLite sidecars. The two directories must belong to the same store. Keep their parents independent of the recovery destination.

To migrate, stop writers and rebuild into new directories. Verify the result before switching. The final command creates an independent single-directory copy under an existing backup parent.

```sh
bun src/cli.ts rebuild "$HOME/.keewebx-revisions" "$HOME/node-state" --output-data-dir "$HOME/node-data"
bun src/cli.ts check "$HOME/node-state" --data-dir "$HOME/node-data"
bun src/cli.ts rebuild "$HOME/node-state" "$HOME/backups/copy-1" --data-dir "$HOME/node-data"
```

## Find a vault and select a revision

After a restart you can discover the IDs directly from the read-only store. The first command returns a JSON object with a sorted `vaults` array. Set `VAULT_ID` to the ID of the vault you want to inspect, then run the second command. For split storage add the same `--data-dir` option to both commands.

```sh
bun src/cli.ts list "$HOME/.keewebx-rebuilt"
bun src/cli.ts list "$HOME/.keewebx-rebuilt" --vault "$VAULT_ID"
```

The second command returns one JSON object for that vault.

| Field | How to use it |
| --- | --- |
| `heads` | Complete branch tips. Select one ID as `REVISION_ID` to export a particular branch. |
| `pending` | Stored versions with missing ancestors. You can request an exact version even if its history is incomplete. |
| `missing` | Absent parents to locate in a second store. These IDs cannot be exported from this copy. |
| `revisions` | Every stored version, including older ancestors. Each row contains `revisionId`, `parents` and the recorded `timestamp` in milliseconds since the Unix epoch. Follow the parent IDs to locate an earlier version. |

The lists are sorted by ID. Their order and the recording times do not indicate which branch to keep. When in doubt, export the candidates under different names and compare them in an editor. An unknown vault returns empty lists. The index uses metadata only. Run `check` to verify the file contents. A concurrent commit during the scan returns `busy` without a partial list.

The package calls are `storeVaultIds(location)` and `storeRevisionIndex(location, vaultId)`. For aggregate counts without IDs, keep using `history`.

## Export a stored file

Use `export` to retrieve the original file bytes after restarting or rebuilding a store. Use the IDs from `list` or the writing application. Choose a new filename under an existing directory outside both store directories. These examples assume the stored snapshots are KDBX files.

```sh
bun src/cli.ts export "$HOME/.keewebx-rebuilt" "$HOME/recovered.kdbx" --vault "$VAULT_ID"
bun src/cli.ts export "$HOME/node-state" "$HOME/branch.kdbx" --data-dir "$HOME/node-data" --vault "$VAULT_ID" --revision "$REVISION_ID"
```

The first command follows ancestry to the only complete tip. It reports `ambiguous` if there are multiple complete branches and `incomplete` if any ancestors are missing in this vault. Timestamps never break ties. Use `--revision` with a known revision ID to request one exact snapshot, including an earlier version or one whose parents are unavailable. A missing or damaged snapshot fails the export. The tool never substitutes another version.

The command verifies the selected snapshot, closes the read-only store, then stages the bytes beside the requested output. The destination filesystem must support hard links and directory fsync. The exclusive link preserves existing files. If the store changes during the read, retry after the writer finishes.

An interruption can leave a temporary `.keewebx-export-*` directory. If cleanup or the final directory flush fails, the new file may already exist. Check it in a compatible editor and use a fresh filename for any retry.

The package API `exportRevision(location, vaultId, file, revisionId?)` returns the number of bytes exported. Use `storeVaultHistory` to look up individual branch IDs.

## Resume after an interrupted write

If a read-only command reports `recovery-required`, stop writers and leave the database and its journal together. Run the following from the package directory with write access to the store.

```sh
bun src/cli.ts recover "$HOME/.keewebx-revisions"
```

SQLite performs its normal rollback on open. The command then runs the same checks as `check`. It does not recreate missing records or remove an unreadable revision. If verification fails, preserve the files for diagnosis.

## Fill gaps from a local backup

Use `repair` when a stored revision refers to a missing parent. It follows only the ancestors needed by the selected vault. Independent branches stay in the backup. An empty vault stays empty. To bring in those branches or populate a new vault, use `complete` below.

Set `VAULT_ID` to the 64-character vault ID supplied by `list` or the writing application. Give the target first and the read-only backup second. This example uses the split target and single-directory backup from the migration above. If the backup also has a separate data directory, pass it with `--source-data-dir`.

```sh
bun src/cli.ts repair "$HOME/node-state" "$HOME/backups/copy-1" --data-dir "$HOME/node-data" --vault "$VAULT_ID"
```

Review the counts before adding `--apply`. If any ancestors are unavailable, locate a backup containing the full chain. Applying the repair checks the existing contents of the selected vault and recalculates the plan before writing. When there are no gaps, both commands skip opening the backup. A successful zero-copy result confirms nothing about the backup itself.

```sh
bun src/cli.ts repair "$HOME/node-state" "$HOME/backups/copy-1" --data-dir "$HOME/node-data" --vault "$VAULT_ID" --apply
bun src/cli.ts check "$HOME/node-state" --data-dir "$HOME/node-data"
bun src/cli.ts history "$HOME/node-state" --data-dir "$HOME/node-data"
```

Use `planHistoryRepair(location, backup, vaultId)` to compare a vault with another local store without changing either. The returned `required` list contains available missing ancestors in parent-first order. If `unavailable` contains any IDs, the backup cannot fill every gap. This scan checks metadata only. It reads just the required ancestry from the backup, so an unreadable record on an unrelated branch does not block repair. An empty target vault returns empty lists.

Call `repairVaultHistory(location, backup, vaultId, guard)` to fill those gaps. The backup opens read-only. A missing ancestor anywhere in the plan stops the repair before any writes. The synchronous guard runs once per attempted insert. Recovery verifies and commits one record at a time, leaving existing branches intact. A failed read, interruption or concurrent change can leave earlier commits in place. Fix the problem and run the same operation again to resume. The result describes the remaining heads, which can still include forks.

## Complete one vault from another local store

Use `complete` to add missing versions, including independent branches, to an initialized target. The first directory is the **target**. The second is the read-only **source**. Use the same `VAULT_ID` as for `repair`. A file name or revision ID cannot identify the vault.

Preview the counts before copying. The preview reads only metadata and leaves both stores unchanged. For split stores, pass the target data directory with `--data-dir` and the source data directory with `--source-data-dir`.

```sh
bun src/cli.ts complete "$HOME/target" "$HOME/source" --vault "$VAULT_ID"
```

If the preview reports unavailable ancestors, obtain the missing versions before retrying. With `--apply`, the command checks the existing contents of the selected target vault, even when the preview shows no missing revisions. It recalculates the plan and stops before the first write if a target record is unreadable or a dependency is missing. It verifies new records, commits parents before children and leaves other vaults unchanged. After an interruption, repeat the same command to resume from committed versions.

```sh
bun src/cli.ts complete "$HOME/target" "$HOME/source" --vault "$VAULT_ID" --apply
bun src/cli.ts check "$HOME/target"
```

The tool keeps every branch for review in an editor. Repeating the command with unchanged stores copies zero revisions. The corresponding package calls are `planVaultCompletion(target, source, vaultId)` and `completeVaultHistory(target, source, vaultId, guard)`. The latter returns the copied revision IDs in order, along with the final heads, pending versions and missing ancestors.

## Rebuild a local store

Stop writers before a planned migration and reserve space for a second database. Use a new directory outside the source.

```sh
bun src/cli.ts rebuild "$HOME/.keewebx-revisions" "$HOME/.keewebx-rebuilt"
bun src/cli.ts check "$HOME/.keewebx-rebuilt"
```

`rebuild` opens the source read-only. SQLite's `VACUUM INTO` rebuilds the tables and indexes from a consistent snapshot. Any later writes stay in the source. The tool assigns the copy its own store ID, checks SQLite integrity and reads back every revision before publishing the new configuration. The original and running processes keep using their existing paths.

A migration using `CREATE TABLE AS SELECT` can preserve all four revision columns but lose the primary key on `(vaultId, revisionId)`. Ordinary opens, including `check` and `recover`, report `integrity` in this case. Run `rebuild` into a fresh destination. For a store with the original two tables and no additional schema objects, the tool can recreate the missing key in the copy. Allow space for an extra copy of the revision table during this operation. Duplicate keys, even for identical rows, stop the rebuild. Additional unique constraints that could displace a stored revision also cause an integrity error.

Keep the destination exclusively for the rebuild. If its database or state directory is replaced, or a second SQLite connection commits during readback, the tool stops before publishing the configuration. A failed or interrupted operation may leave a directory without a usable configuration. Inspect that directory and retry with a fresh destination. This operation requires a readable source. It cannot reconstruct missing rows or repair damaged payloads.

## Adapter

Use `openStore(directory)` with the shared `revisionNode` and call `store.close()` in a `finally` block. The caller supplies device authorization and a synchronous guard that throws on revocation. The adapter verifies each incoming snapshot, stores signed metadata and original ciphertext in separate SQLite columns in one immediate transaction, and verifies the committed row on readback. Repeated writes preserve the first row for a vault and revision. A writer blocked for two seconds receives a typed `StorageError` with code `busy`.

The guard runs inside the write transaction. Calls back into the same handle during the guard fail with `busy`, including `close()`. A stored revision can contain up to 8 KiB of metadata and 32 MiB of ciphertext. Oversized records fail verification with `integrity`.

Treat the local account and parent directory as trusted. Stop the monitor and all writers before replacing files. An open handle reports `store-changed` at its next check if the database or configuration path is replaced or the configuration timestamp, size or contents change. This includes an in-place configuration restore that preserves the timestamp and size. Close that handle, keep both versions and inspect the files before reopening. These checks do not detect every possible in-place database edit and do not coordinate external writers. Keep the directory outside source control. There is no background replication or recovery service in this package.

## Local capacity regression

From the repository root, run this test in a disposable 2 MiB filesystem. It checks that a failed 4 MiB write preserves the original bytes. It then fills the volume partway through an ancestor repair, releases space and checks all five versions and the unchanged backup after reopening. A second failure while rebuilding a missing primary key leaves the staged database unpublished. Retrying on a larger volume recovers all five versions. A failed export leaves no partial file and a smaller retry succeeds. Finally the test verifies that running out of space during configuration creation leaves no final configuration. It uses synthetic data and mounts no host directories.

```sh
bun build companions/headless/tests/capacity.ts --target=bun | \
  docker run --rm -i --network none --user 1000:1000 \
    --tmpfs /trial:size=2m,mode=1777 oven/bun:1.4.5-slim bun -
```

## Docker Compose monitor

This example runs the local SQLite monitor in the background. It has no replication or automatic backup job. Keep the three host directories outside the checkout. Choose existing local filesystems with SQLite locking and make the directories writable by the account running these commands.

From `companions/headless`, with the workspace dependencies installed, build the CLI bundle before building the image. The build context contains only the generated JavaScript.

```sh
export STORE_STATE="$HOME/keewebx-node/state"
export STORE_DATA="$HOME/keewebx-node/data"
export STORE_BACKUPS="$HOME/keewebx-node/backups"
export STORE_UID="$(id -u)"
export STORE_GID="$(id -g)"
mkdir -p "$STORE_STATE" "$STORE_DATA" "$STORE_BACKUPS"
bun run build:cli
docker compose config --quiet
docker compose build
```

For a fresh installation, initialize the store **once**. The CLI creates a new `store` subdirectory inside each of the state and data mounts. If you have an existing store, use the migration instructions above with `"$STORE_STATE/store"` and `"$STORE_DATA/store"` as the two new directories and skip initialization.

```sh
docker compose run --rm monitor init /state/store --data-dir /data/store
```

Keep the same environment variables for every Compose command. Check the store before startup. If interrupted writes require recovery, stop writers and run the recovery command with the same paths.

```sh
docker compose run --rm monitor check /state/store --data-dir /data/store
docker compose up -d
docker compose logs monitor
```

To make an independent copy, stop writers first and choose an unused destination in the backups mount. Check the result before relying on it.

```sh
docker compose run --rm monitor rebuild /state/store /backups/copy-1 --data-dir /data/store
docker compose run --rm monitor check /backups/copy-1
```

For an upgrade, keep the original directories, stop the monitor with `docker compose stop`, update the checkout and workspace dependencies, then repeat the bundle build, image build, check and startup. Do not rerun `init`. Use `docker compose down` to remove the monitor container while retaining all three host directories.
