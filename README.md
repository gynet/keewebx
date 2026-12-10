# <img src="modules/ui/assets/keewebx-logo.svg" width="36" height="36" alt="" align="top"> KeeWebX

**Your data, your control.** KeeWebX is a web-centric, local-first password manager for KeePass KDBX 4 vaults. Unlock, edit, and save your vault in your browser, with no account or backend required.

[![Try the demo](https://img.shields.io/badge/demo-keewebx.app%2Fdemo-f5b324?style=flat-square)](https://keewebx.app/demo)
[![Latest release](https://img.shields.io/github/v/release/gynet/keewebx?style=flat-square)](https://github.com/gynet/keewebx/releases/latest)
[![License: MIT](https://img.shields.io/github/license/gynet/keewebx?style=flat-square)](LICENSE)

[Open your vault](https://keewebx.app/app) · [Download for offline use](https://github.com/gynet/keewebx/releases/latest) · [Try the demo](https://keewebx.app/demo)

Download and extract a release, then open `index.html` to run KeeWebX offline. You can also serve the same files from any static host. Your vault is a standard `.kdbx` file you can back up, move between devices, and open in another compatible KeePass client. WebDAV sync is optional and uses a server you choose.

<p align="center">
  <img src="screenshots/colorful-tags.png" alt="KeeWebX with the demo vault open on desktop" width="72%">
  &nbsp;
  <img src="screenshots/phone-demo.png" alt="KeeWebX showing the same demo entry on a phone" width="22%">
</p>

- **Web-centric by design.** The app was rewritten in TypeScript and Preact. The same editor runs on desktop and mobile, from the official site, your static host, or a downloaded copy.
- **Private by default.** KeeWebX decrypts and encrypts the vault in your browser. Opening a local file does not upload it. When you configure WebDAV, the browser sends encrypted vault bytes to the server you selected.
- **Local-first.** Keep an encrypted copy on your device so you can unlock and edit it offline. Sync is optional.
- **Safety and control.** Keep an encrypted KDBX backup wherever you choose. You can verify it opens and restore it in any compatible KeePass client.

## Use it locally

Download `keewebx-new-<version>.zip` or `.tar.gz` from [Releases](https://github.com/gynet/keewebx/releases/latest), verify its accompanying SHA-256 checksum, and extract the complete archive.

Double-click `index.html` to open KeeWebX directly. To run a local HTTP server, install [Node.js](https://nodejs.org/en/download) and run this command from the extracted directory.

```sh
npx http-server . -a 127.0.0.1 -p 8080
```

Open `http://127.0.0.1:8080/` in your browser.

Keep the HTML files and bundled assets together. HTTPS or localhost enables features that require a secure context. Passkeys also depend on browser and authenticator support. Direct `file://` use reads the bundled assets without a service worker and blocks communication with `keewebx.app` and its subdomains. Your configured WebDAV synchronization and other external services remain available. Website icons are downloaded directly instead of through an app server.

KDBX encryption and decryption run in your browser. A browser-cache save does not update the external file you originally selected: download KDBX to save an external copy. Keep an independent encrypted backup. WebDAV synchronization and optional network features make requests only when configured or used, including in local HTML.

See [the self-host guide](docs/self-host.md) for deployment details.

The original interface is available in the [Classic v0.4.12 archive](https://github.com/gynet/keewebx/releases/tag/v0.4.12).

[Move a vault from KeeWeb](https://keewebx.app/keeweb-alternative)

## Features

- Open local KDBX files, use password and key-file combinations, configure supported passkeys, and work with multiple vaults.
- Edit entries, protected and multiline fields, groups, tags, expiry dates, icons and templates. Restore entry history, manage attachments, and choose from themes including the original color palettes.
- Search selected fields, protected values and history with explicit options; use keyboard shortcuts, sorting, color filters and mobile navigation.
- Generate passwords, manage OTP credentials, review password warnings, and import or export supported formats.
- Save to WebDAV, see per-vault synchronization state, recover from offline or failed saves, and explicitly save or discard when closing a vault.
- Use browser autofill with KeeWebX Connect, with explicit access approval and session controls.

Use the sidebar’s database menu to save or close a vault. The key icon in the bottom toolbar opens the password generator. Entry details keep Edit and More actions together; copy, reveal and website actions stay beside their fields. Use a group’s `⋯` menu to manage it, and click an entry’s icon or choose Change icon and color from More to set a color flag. On a phone, the panel button opens the same navigation and tools.

The current web interface keeps one main App per site and browser storage partition.
Opening it again shows **KeeWebX is already open** with **Close this tab** as the
main action and **Try switching to KeeWebX** as an alternative. A fresh duplicate
opened by another page attempts to close automatically. If the browser keeps it
open, the page explains how to close it manually. The original App keeps its vault;
the duplicate does not start another database session. A visible waiting page
can continue after the main App closes. See
[single-instance behavior and limits](modules/ui/docs/single-app.md).

The official app at `https://keewebx.app` checks for updates on startup and applies a ready update before unlock. The check waits up to 2.5 seconds. An unlocked vault keeps its current version until it is safe to reload.

Local HTML and self-hosted releases have no app update checker or automatic app updates. Download a new archive when you choose to update. Self-hosted copies can still cache their own assets for offline use.

## Browser extension

[KeeWebX Connect releases](https://github.com/gynet/keewebx/releases) provide browser autofill. Choose the app location in the extension, open and unlock a vault, then approve the connection in KeeWebX. Access can be limited to selected vaults and revoked from the app's extension settings.

For Chrome, Edge and Firefox, follow the [extension setup guide](modules/extension/README.md#connect-to-the-web-app). Use `https://keewebx.app/app` for the hosted app; replace old `/preview/` addresses. Setup and troubleshooting are also available in the extension's options, including before a connection succeeds.

For **iOS Safari with Userscripts**, install the experimental [KeeWebX Connect userscript](modules/extension/userscript/README.md) and authorize your unlocked app once. Tap the key beside a login field and select an account, or enable single-match fill. The script first contacts the authorized App through the manager's local storage. If a local request fails, retry to use a temporary page that hands off a direct MessagePort and closes. Keep the App open so it can handle requests.

## Development

```sh
git clone https://github.com/gynet/keewebx.git
cd keewebx
bun install
bun run test
bun run build
```

The build writes the app to `dist/`. Serve that directory or run `bun run dev` to start the development server at `http://localhost:8085`.

| Package | Purpose |
| --- | --- |
| `modules/ui` | App interface, built with Preact |
| `modules/ui-kit` | Shared presentation helpers |
| `modules/vault` | Vault models, storage, synchronization and application services |
| `modules/db` | KDBX database library |
| `modules/extension` | Browser autofill extension |

The vault package is independent of the app interface. Browser acceptance covers Chromium and Firefox; individual tests identify browser-specific capability limits.

## License and credits

[MIT](LICENSE). Project origins and acknowledgments include Antelle’s [KeeWeb](https://github.com/keeweb/keeweb) and [kdbxweb](https://github.com/keeweb/kdbxweb). See [third-party notices](THIRD-PARTY-LICENSES.md) for bundled dependencies.
