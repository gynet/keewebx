# KeeWebX Headless

## Start

Open a terminal in the extracted package and run

```sh
./keewebx-headless start
```

1. On first use, scan the QR code in **Mesh** within ten minutes. Compare
   the two codes. Type `yes` on the node only if they match.
2. Keep the command running. In the unlocked browser, open **Mesh → Shared
   vaults** under this device. The browser shows **Online** when connected.
   Expand this section if it is collapsed.
3. Select the vaults you want to share. Wait for **Snapshot saved.** on
   the node. Pairing alone transfers no files.

Use Ctrl+C to stop. Run the same command to reconnect with the saved pairing.
An offline peer is retried automatically. A restart does not require a new QR code.

The node uses direct connections. Keep the Mesh panel visible while sharing.
It saves encrypted KDBX copies on a fresh listing and skips unchanged copies.
A listing is refreshed on a new connection or a change in sharing.
The node does not unlock vaults, publish stored copies, merge edits, or
use hosted TURN. **Online** indicates a live connection. Check the terminal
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
