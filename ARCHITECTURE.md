# KeeWebX architecture

The browser app and the headless tool share TypeScript libraries. Only the browser app opens a vault. A peer that stores ciphertext can verify a signed revision without decrypting its entries.

## Core application

| Directory | Responsibility |
| --- | --- |
| [core/db](core/db) | KDBX reader, writer, key derivation, encryption and decryption |
| [core/vault](core/vault/src) | Vault sessions, [merge decisions](core/vault/src/comp/app/vault-merge.ts), [storage interface](core/vault/src/storage), [events](core/vault/src/framework/events.ts) and [extension registration](core/vault/src/extension-host) |
| [core/ui](core/ui/src) | Browser app, unlock and editing flows, [extension host](core/ui/src/extension-host) and application build |
| [core/ui-kit](core/ui-kit) | Components and styles shared by the app and browser client |
| [core/extension-contract](core/extension-contract) | Manifest validation, version compatibility and theme schemas |
| [core/extension-sdk](core/extension-sdk) | Tools for authoring and validating theme packs |

## Shared libraries

| Workspace | Responsibility |
| --- | --- |
| [crypto](shared/crypto/src) | Device identities, signatures and hashes |
| [p2p](shared/p2p/src) | Discovery, pairing, transport interfaces, authenticated sessions and the browser WebRTC adapter |
| [mesh](shared/mesh/src) | Per-vault device permissions and revocation |
| [sync](shared/sync/src) | Revision history, encrypted snapshot exchange, verification, receipts and queued transfers |
| [backup](shared/backup/src) | Snapshot creation, integrity checks, ordering and storage limits |

Libraries work through explicit inputs and adapters. The shared sync engine handles encrypted bytes. When changes diverge, the unlocked vault decides whether to merge them or ask for review.

## Official extensions

Each extension exports its public entry points in its package manifest. Keep the UI and its adapters together. The host registers contributions through those entry points.

- [Linked Local File](extensions/linked-local-file) owns file selection, access checks and writes to a linked file.
- [WebDAV](extensions/webdav) owns remote file requests and connection screens. [Browser authentication](extensions/webdav/browser-auth) holds the optional sign-in policy.
- [Connect](extensions/connect) includes the [app server](extensions/connect/server), the [handoff page and worker](extensions/connect/bridge), the [browser extension and userscript](extensions/connect/client) and [diagnostic event definitions](extensions/connect/diagnostics).
- [Themes](extensions/themes) owns built-in palettes, imported packs and theme selection.
- [KeeWebX Mesh](extensions/keewebx-mesh) manages devices, network settings, per-vault sync, conflict review and browser persistence. [Backup history](extensions/keewebx-mesh/backup) has its own entry point so the host can enable it independently.

The browser extension uses `@keewebx/mesh-extension`. The shared catalog library uses `@keewebx/mesh`.
Upgrades retain the `core.device-sync` extension ID, the `deviceSync.*` browser preferences and
the `device-sync` IndexedDB key prefixes. Existing builds can still disable the extension with
`KEEWEBX_DEVICE_SYNC=0`.

## Companion applications

[KeeWebX Headless](companions/headless) provides a local CLI, filesystem checks and a SQLite store for signed, encrypted revisions. The CLI currently supports initialization and integrity checks.

## Development

Use Bun and Node.js 22.15 or later. Run commands from the repository root.

```sh
bun install --frozen-lockfile
bun run check:boundaries
bun run test
bun run build
```

Keep unit tests in the workspace that owns the behavior. Cross-workspace browser tests live in [e2e](e2e). The [dependency checks](scripts/check-boundaries.ts) enforce ownership and restrict access to privileged entry points.
