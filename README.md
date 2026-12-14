# <img src="modules/ui/assets/keewebx-logo.svg" width="36" height="36" alt="" align="top"> KeeWebX

**A modern KeePass web client.** Open and edit the KDBX 4 vault you already use in KeePass or KeePassXC. No account or backend required.

[![Try the demo](https://img.shields.io/badge/demo-keewebx.app%2Fdemo-f5b324?style=flat-square)](https://keewebx.app/demo)
[![Latest release](https://img.shields.io/github/v/release/gynet/keewebx?style=flat-square)](https://github.com/gynet/keewebx/releases/latest)
[![License: MIT](https://img.shields.io/github/license/gynet/keewebx?style=flat-square)](LICENSE)

[Open your vault](https://keewebx.app/app) · [Download for offline use](https://github.com/gynet/keewebx/releases/latest) · [Try the demo](https://keewebx.app/demo)

Want to run KeeWebX offline? Grab the release ZIP, unzip it, and double-click `index.html`. You're good to go. You can serve the same files from any static host. Save your vault as a standard `.kdbx` file you can back up, move between devices, and reopen in KeePass or KeePassXC. If you want to sync, pick your own WebDAV server.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="screenshots/new-desktop-dark.png">
    <img src="screenshots/colorful-tags.png" alt="KeeWebX with the demo vault open on desktop" width="72%">
  </picture>
  &nbsp;
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="screenshots/new-phone-dark.png">
    <img src="screenshots/phone-demo.png" alt="KeeWebX showing the same demo entry on a phone" width="22%">
  </picture>
</p>

- **Web-centric by design.** The app was rewritten in TypeScript and Preact. The same editor runs on desktop and mobile, from the official site, your static host, or a downloaded copy.
- **Private by default.** KeeWebX decrypts and encrypts the vault in your browser. Opening a local file does not upload it. When you configure WebDAV, the browser sends encrypted vault bytes to the server you selected.
- **Local-first.** Keep an encrypted copy on your device so you can unlock and edit it offline. Sync is optional.
- **Your data, your control.** Keep an encrypted KDBX backup wherever you choose. You can verify it opens and restore it in any compatible KeePass client.

## Use it locally

Download `keewebx-new-<version>.zip` or `.tar.gz` from [Releases](https://github.com/gynet/keewebx/releases/latest), verify its accompanying SHA-256 checksum, and extract the complete archive.

Double-click `index.html` to open KeeWebX in your browser. Want to run it on localhost? With [Node.js](https://nodejs.org/en/download) installed, run this from the extracted folder.

```sh
npx http-server . -a 127.0.0.1 -p 8080
```

Open `http://127.0.0.1:8080/` in your browser.

Keep the HTML files and bundled assets together. HTTPS or localhost enables features that require a secure context. Passkeys also depend on browser and authenticator support. Direct `file://` use reads the bundled assets without a service worker and blocks communication with `keewebx.app` and its subdomains. Your configured WebDAV synchronization and other external services remain available. Website icons are downloaded directly instead of through an app server.

KDBX encryption and decryption run in your browser. A browser-cache save does not update the external file you originally selected: download KDBX to save an external copy. Keep an independent encrypted backup. WebDAV synchronization and optional network features make requests only when configured or used, including in local HTML.

Only the official app checks for and applies updates. To update a local or self-hosted copy, replace the extracted files with a newer release.

See [the self-host guide](docs/self-host.md) for deployment details.

The original interface is available in the [Classic v0.4.12 archive](https://github.com/gynet/keewebx/releases/tag/v0.4.12).

[Move a vault from KeeWeb](https://keewebx.app/keeweb-alternative)

## Features

- Open local KDBX files, use password and key-file combinations, configure supported passkeys, and work with multiple vaults.
- Open, drop, or create a vault in browser storage. In Chrome or Edge, check **Link to local file** and select the KDBX you opened. For a new vault, choose **Settings → Database → Download KDBX** first, then link that download. Future saves update the selected file.
- Edit entries, protected and multiline fields, groups, tags, expiry dates, icons and templates. Restore entry history, manage attachments, and choose from themes including the original color palettes.
- Search selected fields, protected values and history with explicit options; use keyboard shortcuts, sorting, color filters and mobile navigation.
- Generate passwords, manage OTP credentials, review password warnings, and import or export supported formats.
- Save to WebDAV, see per-vault synchronization state, recover from offline or failed saves, and explicitly save or discard when closing a vault.
- Use browser autofill with KeeWebX Connect, with explicit access approval and session controls.

<details>
<summary>WebDAV connection help</summary>

If a browser blocks WebDAV, choose your server in **WebDAV connection help** to get settings for your app's origin. See the [self-host guide](docs/self-host.md#webdav-cross-origin-access).

<img src="screenshots/webdav-connection-help.png" alt="WebDAV connection help with a Nextcloud configuration and a Test again button" width="520">

</details>

<details>
<summary>WebDAV with browser sign-in (preview)</summary>

If your server has a separate sign-in page, enable **Also sign in through your browser** for that WebDAV connection. Complete any MFA prompts there, then unlock the vault locally in KeeWebX.

```mermaid
flowchart LR
    A["KeeWebX in your browser"] -->|Encrypted KDBX| B["Your sign-in gateway"]
    B --> C["Your WebDAV server"]
```

Cross-site sync depends on your browser’s cookie policy and your server’s CORS settings. See the [browser sign-in guide](docs/webdav-browser-sign-in.md) or the [Cloudflare Access and Tunnel example](docs/cloudflare-access.md).

<img src="screenshots/webdav-access.png" alt="WebDAV connection with browser sign-in enabled and a separate sign-in URL" width="390">

</details>

## Browser extension

[KeeWebX Connect releases](https://github.com/gynet/keewebx/releases) provide browser autofill. Choose the app location in the extension, open and unlock a vault, then approve the connection in KeeWebX. Access can be limited to selected vaults and revoked from the app's extension settings.

For Chrome, Edge and Firefox, follow the [extension setup guide](modules/client-extension/README.md#connect-to-the-web-app). Use `https://keewebx.app/app` for the hosted app; replace old `/preview/` addresses. Setup and troubleshooting are also available in the extension's options, including before a connection succeeds.

For **iOS Safari with Userscripts**, install the experimental [KeeWebX Connect userscript](modules/client-extension/userscript/README.md) and authorize your unlocked app once. Tap the key beside a login field and select an account, or enable single-match fill. The script first contacts the authorized App through the manager's local storage. If a local request fails, retry to use a temporary page that hands off a direct MessagePort and closes. Keep the App open so it can handle requests.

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
| `modules/client-extension` | Browser autofill extension |

The vault package is independent of the app interface. Browser acceptance covers Chromium and Firefox; individual tests identify browser-specific capability limits.

## License and credits

[MIT](LICENSE). Project origins and acknowledgments include Antelle’s [KeeWeb](https://github.com/keeweb/keeweb) and [kdbxweb](https://github.com/keeweb/kdbxweb). See [third-party notices](THIRD-PARTY-LICENSES.md) for bundled dependencies.
