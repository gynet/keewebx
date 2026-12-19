# KeeWebX Headless

## Start

Open a terminal in the extracted package and run

```sh
./keewebx-headless start
```

1. On first use, scan the QR code in **Mesh** within ten minutes. Compare
   the two codes. Type `yes` on the node only if they match.
2. Keep the command running. In the unlocked browser, set the device type
   to **Headless** in **Mesh**. This enables automatic reconnection when
   you unlock the vault. The browser shows **Online** when connected.
3. Under **Shared vaults**, select the vaults you want to share.
   Wait for **Snapshot saved.** on
   the node. Pairing alone transfers no files.

Use Ctrl+C to stop. Run the same command to reconnect with the saved pairing.
An offline peer is retried automatically. A restart does not require a new QR code.

You can close the Mesh panel. Keep the app tab visible and the vault
unlocked. The browser pauses Mesh when the tab is hidden or locked.
Headless saves encrypted KDBX copies when you reconnect, change sharing
or save an updated vault. It skips unchanged copies.

## Connection

Beta 3 tries a direct connection first. Both devices need internet access
for Mesh discovery, including on the same LAN. The node keeps listening
when the browser is closed.

For fallback, open [KeeWebX Beta](https://beta.keewebx.app/app), open
**Mesh** and allow **KeeWebX Relay (TURN)** when a direct connection fails.
Headless allows this by default. The browser must opt in. The standalone
web download supports direct connections with Headless.

Only a failed direct negotiation with a discovered peer triggers a request
to the Beta service. The terminal prints `Mesh connected via KeeWebX Relay.`
when the node uses the relay. Temporary access lasts up to ten minutes,
is shared by the running node's sessions and is never saved to disk.
After expiry the next failed direct negotiation can request access again.
If the browser asks for another attempt, allow it in Mesh. Service limits apply.

The node cannot unlock vaults, publish stored copies or merge edits.
**Online** indicates a live connection. Check the terminal
to confirm a backup. See [storage maintenance](STORAGE.md) for exports and recovery.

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

For separate locations, omit `dir` and put only the
settings you want to change in `~/.keewebx-headless.json`. For example,
to reuse a profile created with a custom path in Beta 1, use

```json
{ "profile": "/path/to/existing/profile" }
```

| Setting | Default | Purpose |
| --- | --- | --- |
| `profile` | `~/.keewebx-headless` | Device identity and saved pairings |
| `store` | `~/.keewebx-headless-store` | Encrypted snapshots and local history |
| `invitationFile` | Omitted | Also write the first invitation to a new file for import |
| `relay` | `true` | Set to `false` to use direct connections only |
| `stun` | Mesh default | Optional array of STUN URLs for direct connection discovery |

Use separate directories for the profile and the store. The parent directories
must already exist. Both commands accept `--config <file>`. Relative paths
are resolved from that file's directory. For an invitation file, choose a new
name and delete it after use. Keep invitations and the profile private.

## Builds

Use the **KeeWebX Headless** workflow artifact for your platform. Pick
`macos-arm64` on Apple Silicon or `macos-x64` on Intel Macs. The macOS
builds have no Developer ID signature or notarization. Linux requires glibc,
and x64 requires SSE4.2. Extract the artifact ZIP, check the archive with
`shasum -a 256 --check *.tar.gz.sha256` and unpack it.

The two-command interface starts with Beta 2. The published
[Beta 1](https://github.com/gynet/KeeWebX/releases/tag/v0.5.0-beta.1)
only pairs and exits. Use `./keewebx-headless --version` to check the build.

To build locally, use Bun 1.3.11. Run `bun install --frozen-lockfile` at the
repository root. From `companions/headless`, run `bun run build:cli`,
`bun run build:native` and `bun run package:native`. The package appears
in `dist/`.
