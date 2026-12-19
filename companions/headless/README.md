# KeeWebX Headless

KeeWebX Headless stores encrypted snapshots using the shared `RevisionStore`.
Storage commands run locally without network access or vault passwords.
The standalone executable also supports direct device pairing from a
terminal. Only `pair` starts discovery. Pairing alone does not share a
vault or start a remote receiver.

## Try a standalone build

Choose Linux (glibc) or macOS, then x64 or ARM64. Download the matching
`keewebx-headless` archive and its `.sha256` file from the
[Beta release](https://github.com/gynet/KeeWebX/releases/tag/v0.5.0-beta.1).
The **KeeWebX Headless** workflow also provides both files inside a single
ZIP per platform. Extract that ZIP before checking the archive.

Linux x64 uses Bun's baseline target and requires SSE4.2. The macOS
packages have no Developer ID signature or notarization.

For example, on Linux x64, start with a new directory in your home folder.

```sh
package=keewebx-headless-v0.5.0-beta.1-linux-x64
shasum -a 256 --check "$package.tar.gz.sha256" &&
    tar -xzf "$package.tar.gz" &&
    cd "$package"
./keewebx-headless --version
./keewebx-headless --help
./keewebx-headless init "$HOME/.keewebx-revisions"
./keewebx-headless status "$HOME/.keewebx-revisions"
```

Run `init` only once per store. The executable includes its runtime. In the
examples below, replace `bun src/cli.ts` with the path to the executable.
`start` monitors local storage. To follow one vault between two local stores,
see [Keep a local copy up to date](#keep-a-local-copy-up-to-date).

For this Beta, use Bun 1.3.11 to build from source, matching the packaged
CLI and its profile format. Run `bun install --frozen-lockfile` at the
repository root, then run
`bun run build:cli && bun run build:native && bun run package:native` from
`companions/headless`. The archive under `dist/` includes the standalone
executable, the storage-only `cli.js` for Bun, notices and the source revision
in `BUILD.txt`.

## Pair a device

Run the standalone binary as the OS user that will own the node. In an
interactive terminal with room for the QR code, run

```sh
./keewebx-headless pair
```

Open KeeWebX Mesh on the other device, enable sync and scan the code.
For an invitation file, use the following command instead. Choose a new
file each time. In a wide terminal this also prints the QR code.

```sh
./keewebx-headless pair --out invite.kwx-pair
```

Import the invitation in KeeWebX Mesh within ten minutes. Compare the two
codes and type `yes` at the terminal only if they match. Press Enter to
decline or Ctrl+C to cancel. Keep the process running until both sides
finish. Delete the invitation file when done. Keep invitations and QR
codes out of logs and screenshots.

Run `./keewebx-headless devices` to count locally saved devices after a
restart. This count does not imply availability or permission to read or
write any vault. An interrupted final confirmation can leave a local record
even if the other device has not finished.

Both commands accept `--profile <directory>` and default to
`~/.keewebx-headless`. Use a separate directory from revision stores and
their backups. The first pairing initializes this directory. Keep it on
persistent local storage. It contains the node's device identity and local
pairings, uses the bundled runtime's structured clone format and is not
an encrypted or portable export. Do not publish the profile or clone it to
a second node. If the application cannot read the profile it stops.

The native transport uses the same discovery services as the browser and
tries a direct WebRTC connection. It does not require a browser on the
node. Hosted TURN fallback and autonomous vault admission are not included.
The batch receiver below still requires a configured host.

## Receiving a batch

An application with an existing `RevisionLink` can call
`await receiveHeadlessRevisions(location, link)` from `@keewebx/headless`.
Initialize the store before the first batch. The call opens a fresh handle
and closes it on completion or interruption.

For a persistent receiver, run one `runHeadlessReceiver(location, link)`
task per configured sender and vault. The application still supplies the
link. After each batch, the task closes the store and listens for the next
batch. An interrupted connection triggers a retry after a delay that grows
from 3 to 60 seconds plus up to 2 seconds of jitter. The store stays closed
between attempts. A successful batch resets the delay. Storage errors end
the task and propagate to the caller.

To stop, abort the link's signal and await the task. Aborting an active link
or retry delay rejects the promise. The CLI's `start` command remains a
local monitor.

On a retry, the receiver checks the saved revision and its local receipt
before confirming delivery. A missing or mismatched format 2 receipt is
an integrity error. A concurrent commit during the check requires a retry.
Reading a format 1 record leaves its original format intact. Application
confirmations belong to individual requests, even when the stored copy
has stayed the same.

Run the [Silver receiver trial](../../e2e/exchange/README.md#browser-to-headless-storage)
to exercise browser restarts and recovery after a writer exits. The
**KeeWebX Headless** workflow offers two choices under **Run workflow**.
Choose `native` for builds and recovery trials on Linux and macOS, each on
x64 and ARM64. Choose `pairing` to pair the standalone CLI with Chromium.

## Persistent storage worker

A local host can keep SQLite in its own process. Start one worker
for an initialized store and one vault. The host still owns discovery,
the peer session and delivery receipts. The worker uses the inherited
Node.js IPC channel and opens no listening port.

After building the CLI with `bun run build:cli`, use the dedicated client
from a Bun host or a TypeScript-capable Node.js 24 host with Bun on PATH.
The client imports no SQLite bindings into the parent process.

```ts
import { openInbox } from '@keewebx/headless/inbox-client';

const inbox = await openInbox('dist/cli.js', directory, vaultId);
try {
    for await (const snapshot of revisions) {
        await inbox.put(snapshot);
    }
} finally {
    await inbox.close();
}
```

To launch the standalone worker from Node.js without a Bun installation,
replace the `openInbox` call above with
`await openInbox({ executable: '/opt/keewebx/keewebx-headless' }, directory, vaultId)`.

Pass a directory path or `{ state, data }` for a split store. Each snapshot
contains a `revision` and its original `bytes` as an `ArrayBuffer`.
`read(revisionId)` returns a snapshot or `undefined`. Wait for each operation
before starting another. A concurrent request rejects immediately. Closing
waits for an accepted operation and then for the worker to exit.

A request times out after ten seconds and retires the worker. The
`inbox.exited` promise resolves to an error if the worker fails, including
while idle, or to `undefined` on a clean shutdown. After a failure, open a
fresh client and read the revision before retrying an interrupted write.

### Low-level IPC

For hosts that manage their own child processes, use the same CLI directly.

```js
import { spawn } from 'node:child_process';

const worker = spawn('bun', ['--no-install', 'dist/cli.js', 'inbox', directory, '--vault', vaultId], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'json'
});
```

Pass `--data-dir <path>` for split storage. Wait for `{type: 'ready'}` and
send one message at a time with `worker.send()`. A reply arrives on the
worker's `message` event. Snapshot bytes use standard padded Base64.

| Request | Reply |
| --- | --- |
| `{type: 'read', revisionId}` | `{type: 'missing'}` or `{type: 'snapshot', revision, bytes}` |
| `{type: 'put', revision, bytes}` | `{type: 'stored'}` after durable readback |

The worker keeps one store handle until the parent disconnects or the
worker receives SIGINT or SIGTERM. Wait for exit before switching stores.
A failed operation ends the process. If the reply was lost, reopen the
worker and read the revision by ID before sending the payload again.
The [browser trial](../../e2e/exchange/README.md#live-discovery-and-sqlite-delivery)
exercises the bundled CLI across a restart.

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

`start` runs a local read-only monitor in the foreground. It opens the configured store, prints the initial counts, then checks SQLite’s data version once per second. It recounts after another connection commits. Each update checks the store ID, table structure and correspondence between receipts and payload lengths in one read transaction. Use `check` to verify the actual bytes. Several commits can appear in a single update. Stop it with Ctrl+C or SIGTERM. A storage error ends the monitor with exit code 1. This command does not replicate data or install a system service.

## Local storage receipts and upgrades

Use the vault and revision IDs from `list` to check one specific write, including after a process restart.

```sh
bun src/cli.ts receipt "$HOME/node-state" --data-dir "$HOME/node-data" --vault "$VAULT_ID" --revision "$REVISION_ID"
```

The command and `storeReceipt(location, vaultId, revisionId)` verify the selected bytes and return `vaultId`, `revisionId`, `bytes` and `recordedAt`. The timestamp is the local clock in Unix milliseconds at insertion. Clock order has no bearing on ancestry. A receipt describes a local copy only. It cannot establish that another device has received or opened a file.

SQLite format 2 records the receipt and version in one transaction. A retry preserves the first receipt. Rebuilding carries it forward with the snapshot. A missing or inconsistent receipt in format 2 fails verification. Keep the original files for inspection if this happens. No repair command silently replaces a damaged record.

Before upgrading, stop **all** older writers and monitors. Use the older CLI to rebuild and check a separate rollback copy if you need one. Older clients cannot open format 2. The configuration file still uses its original version. Reading, checking or recovering a format 1 database keeps its format. A receipt lookup there reports `receipt-unavailable`. The first successful adapter write verifies all old records, creates the receipt index and changes the SQLite version within the write transaction. Verification runs before taking the write lock and the transaction checks for intervening commits. A failed transaction leaves the old format intact. Imported rows use `recordedAt: null` because the old format lacks local arrival times. To keep the original intact, run the new CLI's `rebuild` into a new directory and switch only after checking the result.

## Separate state and data directories

The original single-directory commands still work. For a new split store, choose two unused directories under existing parents. Keep the same arguments for all subsequent commands.

```sh
bun src/cli.ts init "$HOME/node-state" --data-dir "$HOME/node-data"
bun src/cli.ts check "$HOME/node-state" --data-dir "$HOME/node-data"
```

The state directory holds `config.json`. The data directory holds `revisions.sqlite` and SQLite sidecars. A split store requires distinct directories belonging to the same store. Omit `--data-dir` to use a single directory. Keep external editors away from the live database. Export a separate file for editing and preserve the original when a change is detected.

To migrate, stop writers and rebuild into new directories. Verify the result before switching. The final command creates an independent single-directory copy under an existing backup parent.

```sh
bun src/cli.ts rebuild "$HOME/.keewebx-revisions" "$HOME/node-state" --output-data-dir "$HOME/node-data"
bun src/cli.ts check "$HOME/node-state" --data-dir "$HOME/node-data"
bun src/cli.ts backup "$HOME/node-state" copy-1 --data-dir "$HOME/node-data" --backup-dir "$HOME/backups"
```

## Make and restore a manual backup

`backup` and `backupStore(location, backupDir, name)` take a consistent SQLite snapshot and verify every version and receipt before publishing a separate store. Choose an existing backup directory outside the state and data directories. None of the three directories may contain another. Use a single new directory name for each copy. An existing or interrupted copy is never reused. Later writes remain in the live store. Stop writers first if the copy must include every write up to shutdown.

After making the copy above, check it independently. To restore, choose two fresh paths for the replacement. Leave the current store and earlier backup in place.

```sh
bun src/cli.ts check "$HOME/backups/copy-1"
bun src/cli.ts rebuild "$HOME/backups/copy-1" "$HOME/restored-state" --output-data-dir "$HOME/restored-data"
bun src/cli.ts check "$HOME/restored-state" --data-dir "$HOME/restored-data"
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

An interruption can leave a temporary `.keewebx-export-*` directory. The publisher checks the staged file before linking, flushes the containing directory and checks the final name before reporting success. It follows the same sequence for a new configuration. An unexpected replacement stops publication or confirmation. A failed cleanup or directory flush can leave a complete new file. Preserve both copies for inspection and use a fresh filename for any retry.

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

### Keep a local copy up to date

Use `complete --apply --watch` to keep copying new versions of one vault while
another local process writes to the source store. Both stores must already
exist in separate directories on filesystems that support SQLite locking.
For example, after reviewing the preview above, start the receiver in the
foreground.

```sh
bun src/cli.ts complete "$HOME/target" "$HOME/source" --vault "$VAULT_ID" --apply --watch
```

The receiver checks for existing versions immediately, then checks the
source's SQLite change counter every second. It opens the source read-only.
It never replaces the target's existing versions or chooses between branches.
If a parent is missing, the receiver waits for a commit on either side.
If a writer holds the database busy during a copy, the receiver retries.
Replacing either store stops the receiver so you can check the paths before
restarting it.

Stop with Ctrl+C or SIGTERM. After a restart, use the same command to resume
from the revisions already committed to the target. There is no separate
checkpoint file. Use `--data-dir` for split target storage and
`--source-data-dir` for split source storage. The package API
`followVaultHistory(target, source, vaultId, signal)` yields completion counts,
missing-parent counts or a busy notification. Abort the signal to stop it.

This mode needs two local SQLite stores. To receive from a remote editor,
the host supplies a device session as described in [Receiving a batch](#receiving-a-batch).

### Start a local copy at boot on Linux

The optional `systemd/keewebx-follow.service` in the Linux archive runs
as the local user `keewebx`. Install the binary at
`/opt/keewebx/keewebx-headless`. The example assumes two existing split
stores owned by that user under `/var/lib/keewebx`. The source uses
`source/state` and `source/data`. The target uses `target/state` and
`target/data`. Create a new target once as that user if needed.

From `/var/lib/keewebx`, run these commands as `keewebx`. Set `VAULT_ID`
to a vault from the list and review the preview before enabling writes.

```sh
/opt/keewebx/keewebx-headless list source/state --data-dir source/data
/opt/keewebx/keewebx-headless complete target/state source/state \
    --data-dir target/data --source-data-dir source/data --vault "$VAULT_ID"
```

Put `VAULT_ID=<selected-id>` in `/etc/keewebx/follow.conf`. As an administrator,
run the following from the extracted archive.

```sh
install -m 644 systemd/keewebx-follow.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now keewebx-follow.service
systemctl status keewebx-follow.service
```

The unit restarts after an abnormal termination. A reported storage error
leaves it stopped for inspection. Stop the unit and all other writers before
an upgrade. Keep a separate pre-upgrade backup and restore it into new
directories before rolling back to an older storage format.

## Rebuild a local store

Stop writers before a planned migration and reserve space for a second database. Use a new directory outside the source.

```sh
bun src/cli.ts rebuild "$HOME/.keewebx-revisions" "$HOME/.keewebx-rebuilt"
bun src/cli.ts check "$HOME/.keewebx-rebuilt"
```

`rebuild` opens the source read-only. SQLite's `VACUUM INTO` rebuilds the tables and indexes from a consistent snapshot in a fresh directory on the destination volume. Any later writes stay in the source. The tool verifies the original store ID before assigning the copy its own ID, checks SQLite integrity and reads back every revision. It reserves the destination for writing during the final change check and configuration publication. The original and running processes keep using their existing paths.

A migration using `CREATE TABLE AS SELECT` can preserve all four revision columns but lose the primary key on `(vaultId, revisionId)`. Ordinary opens, including `check` and `recover`, report `integrity` in this case. Run `rebuild` into a fresh destination. For a store containing only the tables in its format, the tool can recreate the missing key in the copy. Allow space for an extra copy of the revision table during this operation. Duplicate keys, even for identical rows, stop the rebuild. Additional unique constraints that could displace a stored revision also cause an integrity error.

Keep the destination exclusively for the rebuild. If its database or state directory is replaced, or a second SQLite connection commits during readback, the tool stops before publishing the configuration. A failed or interrupted operation may leave a directory without a usable configuration. Inspect that directory and retry with a fresh destination. This operation requires a readable source. It cannot reconstruct missing rows or repair damaged payloads.

## Adapter

Use `openStore(directory)` with the shared `revisionNode` and call `store.close()` in a `finally` block. The caller supplies device authorization and a synchronous guard that throws on revocation. The adapter verifies each incoming snapshot, stores signed metadata and original ciphertext in separate SQLite columns in one immediate transaction, and verifies the committed row on readback. Repeated writes preserve the first row for a vault and revision. A writer blocked for two seconds receives a typed `StorageError` with code `busy`.

The guard runs inside the write transaction. Calls back into the same handle during the guard fail with `busy`, including `close()`. A stored revision can contain up to 8 KiB of metadata and 32 MiB of ciphertext. Oversized records fail verification with `integrity`.

Before appending to a vault, the adapter checks its existing contents one revision at a time. It reuses the check for consecutive writes to the same vault until another connection commits. A concurrent commit during validation can cause a retry before the guard runs. Repeated contention returns `busy`. If verification fails, preserve both the store and any independent backup before investigating.

Treat the local account and parent directory as trusted. Stop the monitor and all writers before replacing files. An open handle reports `store-changed` at its next check if the database or configuration path is replaced or the configuration timestamp, size or contents change. This includes an in-place configuration restore that preserves the timestamp and size. Close that handle, keep both versions and inspect the files before reopening. These checks do not detect every possible in-place database edit and do not coordinate external writers. Keep the directory outside source control. There is no background replication or recovery service in this package.

## Local capacity regression

From the repository root, run this test in a disposable 2 MiB filesystem. A failed 4 MiB write must preserve the original bytes and receipt. A separate trial recovers the old format after an interrupted upgrade and retries with a smaller write. The test also fills the volume during ancestor repair, key reconstruction, export and configuration creation. It checks the surviving files, retries and reads back the results. It uses synthetic data and mounts no host directories.

```sh
bun build companions/headless/tests/capacity.ts --target=bun | \
  docker run --rm -i --network none --user 1000:1000 \
    --tmpfs /trial:size=2m,mode=1777 oven/bun:1.4.5-slim bun -
```

## Volume overlap regression

On a Linux Docker host, run these commands from the repository root. The test uses temporary bind mounts to expose the same data under different paths. It checks six rejected layouts, verifies an independent backup and compares the original files byte for byte.

```sh
(cd companions/headless && bun run build:cli)
export BUN_IMAGE=$(awk '$1=="FROM" {print $2; exit}' companions/headless/Dockerfile)
docker pull "$BUN_IMAGE"
bun --no-install companions/headless/tests/mounts.ts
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
docker compose run --rm monitor backup /state/store copy-1 --data-dir /data/store --backup-dir /backups
docker compose run --rm monitor check /backups/copy-1
```

For an upgrade, keep the original directories, stop all writers and stop the monitor with `docker compose stop`. See **Local storage receipts and upgrades** before changing formats. Update the checkout and workspace dependencies, then repeat the bundle build, image build, check and startup. Do not rerun `init`. Use `docker compose down` to remove the monitor container while retaining all three host directories.

## Repeatable deployment trials

Run these opt-in checks from `companions/headless`. They use synthetic records and leave existing stores alone.

### Verify KDBX files and restore a backup on a target volume

Run `bun run build:volume` once in this package with workspace dependencies
installed. Copy just `dist/volume-kdbx.js` to the target machine. The bundle
includes the test fixtures and KDBX reader. The regular CLI stays independent
of the KDBX engine. Use Bun and a local POSIX volume with the filesystem
features described above. The trial takes no existing vault files as input.

From the directory containing the copied script, choose an existing test
parent on the volume and run a baseline check.

```sh
TRIAL=$(bun --no-install volume-kdbx.js prepare "$TRIAL_PARENT")
printf '%s\n' "$TRIAL"
bun --no-install volume-kdbx.js verify "$TRIAL"
```

Save the printed path. After a planned host restart, set `TRIAL` to that
same path and run `verify` again. Each `prepare` creates a different trial.
Run as the same user and leave the trial directory name unchanged.

`verify` reads the original and backup without modifying them, rebuilds
the backup into a fresh temporary directory and verifies all five payloads,
their parent links and receipts in all three stores. It exports five KDBX
4.1 files from the restored store and checks each entry's ID, title and
history. The first vault must automatically select **Latest**. The second
must reject automatic selection and preserve **Left** and **Right**.

To keep the restored store, five exports and `report.json`, choose an
existing output parent outside the trial. Each run creates a fresh
`keewebx-readback-*` child there. The test files open with `disposable fixture`.

```sh
bun --no-install volume-kdbx.js verify "$TRIAL" --keep "$OUTPUT_PARENT"
```

On success, stdout contains one JSON report. With `--keep`, its
`readbackDirectory` field names the child inside `OUTPUT_PARENT`. On failure
the command exits nonzero and may leave a partial output directory. A
successful run confirms the contents at verification time. The script cannot
establish a host reboot or power loss, so both fields remain `unverified`.
Record those events separately. This program does not restart the host.

### Verify a local volume across restarts

Choose an existing test parent on a local filesystem. The first command creates an isolated trial under it, prints the full path and writes five versions in two vaults, plus a verified backup. Keep the printed command and use it again after the planned restart.

```sh
bun --no-install tests/volume.ts prepare "$TRIAL_PARENT"
bun --no-install tests/volume.ts verify "$TRIAL_DIRECTORY"
```

This lightweight variant uses text payloads. Its trial directories and the KDBX trial directories use different formats. The second command reads only the trial. It checks the exact bytes, parent IDs, receipts, a single latest version and two independent branch tips in both copies. Repeat it as needed. It cannot tell whether the host rebooted. Record the OS, processor, filesystem and restart separately. The trial directory remains available for comparison.

### Exercise a container upgrade

Use a local Docker daemon with Compose, a writable temporary directory available to Docker and the base image already present. Build the CLI for each checkout first. Set `PREVIOUS_HEADLESS` to the older checkout's `companions/headless` directory, including its dependencies and bundle.

```sh
bun run build:cli
bun --no-install tests/compose.ts --previous "$PREVIOUS_HEADLESS"
```

Omit `--previous` to exercise a redeployment of the current bundle. The
temporary Compose project first captures a copy with the old CLI. It then
replaces the container on the same mounts, adds a second branch, backs up
and restarts the monitor. The rollback starts the old CLI on fresh mounts
rebuilt from the pre-upgrade copy. Only the new CLI reads the upgraded store.
Restoring the newer backup into another pair of empty mounts must recover
both branches and their receipts. The live store and both backups must
remain byte-for-byte unchanged during recovery.

For the Silver deployment check, install KeePassXC and run the following
command from the repository root after building both CLI bundles. It also
reads back three upgraded files, two rollback files and three restored
files with both KeeWebX and KeePassXC.

```sh
bun --no-install scripts/check-storage-compose.ts --previous "$PREVIOUS_HEADLESS"
```

For emulation, supply a local Linux ARM64 Bun image and the host's static QEMU executable. This variant mounts the two bundles in the supplied image.

```sh
bun --no-install tests/compose.ts --previous "$PREVIOUS_HEADLESS" \
  --arm64-image "$ARM64_IMAGE" --qemu "$QEMU_AARCH64"
```

Record container restarts, emulated processes, native execution and physical power interruption separately. The automated recovery tests model lost uncommitted tail pages using copies of a stopped writer's database and rollback journal.
