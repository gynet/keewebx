# KeeWebX Headless

## Install or upgrade

Download the [Beta 4 archive](https://github.com/gynet/KeeWebX/releases/tag/v0.5.0-beta.4)
for your machine and its matching `.sha256` file. The executable includes its runtime.

| Platform | Archive |
| --- | --- |
| Apple silicon | `keewebx-headless-v0.5.0-beta.4-macos-arm64.tar.gz` |
| Intel Mac | `keewebx-headless-v0.5.0-beta.4-macos-x64.tar.gz` |
| Linux x64 | `keewebx-headless-v0.5.0-beta.4-linux-x64.tar.gz` |
| Linux ARM64 | `keewebx-headless-v0.5.0-beta.4-linux-arm64.tar.gz` |

The macOS builds have no Developer ID signature or notarization. Linux requires
glibc, and x64 requires SSE4.2. For a **KeeWebX Headless** workflow artifact,
extract the outer ZIP first.

In the download folder, verify and unpack the archive. This example uses an
Apple silicon Mac. Substitute the matching filename for a different machine.

```sh
archive=keewebx-headless-v0.5.0-beta.4-macos-arm64.tar.gz
shasum -a 256 --check "$archive.sha256" && tar -xzf "$archive"
```

For an upgrade, stop the previous process with Ctrl+C. Keep your existing
profile and store. Run the new executable as the same user, with the same
`--dir` or `--config` if you used one. Check the build with
`./keewebx-headless --version`.

## Start

Open a terminal in the extracted package and run

```sh
./keewebx-headless start
```

1. On first use, scan the QR code in **Mesh** within ten minutes. Compare
   the two codes. Type `yes` on the node only if they match.
2. Keep the command running. Beta 4 recognizes new Headless pairings
   automatically. For existing pairings, check that the type in **Mesh**
   is **Headless**. The browser reconnects when you unlock the vault and
   shows **Online** when connected.
3. Under **Vaults**, open **Manage sharing** for a vault and select the node.
   Pairing alone transfers no files. Check for **Backup confirmed for this version**
   in the Beta 4 browser.

Use Ctrl+C to stop. Run the same command to reconnect with the saved pairing.
An offline peer is retried automatically. A restart does not require a new QR code.

## Confirm a backup

Headless receives encrypted KDBX copies when you reconnect, change sharing
or save an updated vault. It reads each copy back and compares the bytes
before sending a receipt. The terminal prints `Snapshot saved.` for a new
copy or `Snapshot unchanged.` when the current copy already matches.

**Online** indicates a live connection. **Backup confirmed for this version**
means the browser received a receipt for the current saved version. If you see
**Unsaved changes**, save first. If **Backup not confirmed** persists, check
sharing, reconnect and wait for the receipt. Use Beta 4 on both ends for
live updates and receipts.

Headless cannot unlock vaults, merge edits or send stored copies back to
peers. Keep an independent backup. See [storage maintenance](STORAGE.md)
for export and recovery instructions.

## Connection

You can close the Mesh panel. Keep the app tab visible and the vault
unlocked. Hiding the tab, locking the vault or closing the browser pauses
delivery. The running node keeps listening. Return to the tab and unlock
the vault to reconnect. Both devices need internet access for Mesh discovery,
even on the same LAN.

An active connection sends its first heartbeat after 15 seconds, then waits
15 seconds after each reply to send the next one. A failed probe or a
12-second timeout triggers reconnection. Sleep can delay these checks. The
node checks the connection again after a long pause or a network change.

For fallback, go to **Mesh** on [KeeWebX Beta](https://beta.keewebx.app/app)
and allow **KeeWebX Relay (TURN)** when a direct connection fails.
Headless allows this by default. The browser must opt in. The standalone
web download supports direct connections with Headless.

Both sides try a direct connection first. A failed direct negotiation with
a discovered peer can trigger a request for temporary relay access. Access
lasts up to **2 hours in the browser** and **24 hours on Headless**. The
node shares access across its sessions in memory. It requests a replacement
only when a failed direct attempt needs one. Idle nodes do not renew access.
Service limits apply. The terminal prints `Mesh connected via KeeWebX Relay.`
when the node uses the relay.

## Unpair

```sh
./keewebx-headless unpair
```

This forgets all local pairings for the configured profile. It keeps the
device identity and stored copies. Remove the device in the other browser
before pairing again. The next start displays a new QR code.

## Optional settings

No configuration file is required. To keep everything in one place, run
`./keewebx-headless start --dir ~/KeeWebX`. Use the same directory with
`unpair`. This creates `profile/` and `store/` under that directory and
ignores the settings file. To make it the default, put
`{ "dir": "~/KeeWebX" }` in `~/.keewebx-headless.json` and run `start`.

### Name this node

By default the node suggests **Headless** to other devices. It never uses
your computer's hostname. To distinguish multiple nodes, choose a name in
`~/.keewebx-headless.json`. For example, a node already using `~/KeeWebX`
can use these settings.

```json
{ "dir": "~/KeeWebX", "name": "Home backup" }
```

Restart with `./keewebx-headless start` without `--dir` so the node reads
the file. Keep the same storage settings you used before. Compatible peers
receive the suggested name during pairing and on reconnection.

### Configuration reference

For separate locations, omit `dir` and put only the
settings you want to change in `~/.keewebx-headless.json`. For example,
to reuse a profile created with a custom path in Beta 1, use

```json
{ "profile": "/path/to/existing/profile" }
```

| Setting | Default | Purpose |
| --- | --- | --- |
| `name` | `Headless` | Suggested device name, 1 to 50 characters |
| `profile` | `~/.keewebx-headless` | Device identity and saved pairings |
| `store` | `~/.keewebx-headless-store` | Encrypted snapshots and local history |
| `invitationFile` | Omitted | Also write the first invitation to a new file for import |
| `relay` | `true` | Set to `false` to use direct connections only |
| `stun` | Mesh default | Optional array of STUN URLs for direct connection discovery |
| `diagnostics` | `true` | Set to `false` to stop writing local diagnostic logs |

Use separate directories for the profile and the store. The parent directories
must already exist. Both commands accept `--config <file>`. Relative paths
are resolved from that file's directory. For an invitation file, choose a new
name and delete it after use. Keep invitations and the profile private.

## Local diagnostics

The node writes one JSON record per line to `diagnostics.jsonl` in the
profile directory. With `--dir ~/KeeWebX`, look in `~/KeeWebX/profile/`.
It keeps the previous file as `diagnostics.1.jsonl`. Each file is limited
to 512 KiB and is readable only by the account running the node.

Records include a UTC timestamp, event name, elapsed time and, where relevant,
durations, retry delays, relay lifetimes or a fixed reason. For example,
`heartbeat.ack` records a reply, `webrtc.direct` and `webrtc.relay` show
the path used, and `snapshot.confirmed` records a receipt sent by the node.
Logs omit device identifiers, addresses, file paths, vault contents, invitation
codes and relay credentials. If logging fails, the node disables logging for
that run and continues.

To turn logging off while keeping a single directory, put
`{ "dir": "~/KeeWebX", "diagnostics": false }` in `~/.keewebx-headless.json`
and start without `--dir`. Existing logs remain in place.

## Build from source

To build locally, use Bun 1.3.11. Run `bun install --frozen-lockfile` at the
repository root. From `companions/headless`, run `bun run build:cli`,
`bun run build:native` and `bun run package:native`. The package appears
in `dist/`.
