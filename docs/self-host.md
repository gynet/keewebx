# Self-host KeeWebX

Download `keewebx-new-<version>.zip` or `.tar.gz` from the [latest release](https://github.com/gynet/keewebx/releases/latest) and verify the accompanying SHA-256 checksum. Extract the complete archive and double-click **index.html**. Both archive formats contain the app, offline assets and license notices.

Self-hosted releases and local HTML have no app update checker or automatic updater. To update a static deployment, download a new release and replace the complete directory. Keep an encrypted KDBX backup. Existing bookmarks and app addresses using `next.html`, `classic.html`, or `classic/index.html` open the current interface. Upgrading in place keeps browser-stored vaults on the same origin.

For the original layout, use the standalone Classic archive from [v0.4.12](https://github.com/gynet/keewebx/releases/tag/v0.4.12). Open an exported encrypted KDBX copy when moving between hosting locations.

You can also serve the extracted directory with any static HTTP server, including under a nested path. For local use with [Node.js](https://nodejs.org/en/download) installed, run this command from the extracted directory.

```sh
npx http-server . -a 127.0.0.1 -p 8080
```

Open `http://127.0.0.1:8080/`. HTTPS and local loopback addresses enable offline caching and browser APIs that require a secure context. Browser and authenticator support determines passkey availability.

On `file://`, the app reads its assets directly from the extracted directory. It does not contact `keewebx.app` or its subdomains, register a service worker, or check for updates. Configured WebDAV synchronization and other external services remain available. Website icons are downloaded directly instead of through an app server. Your remote server must allow the browser's file-origin CORS requests (`Origin: null`). Download a newer archive separately to update. Enable “Allow access to file URLs” in Chromium's extension settings if you use extension autofill with local files. Keep all files in the archive together.

Browser storage is not a backup. Keep an encrypted KDBX copy outside the browser before clearing site data or moving to a different origin. Remote storage and browser extensions require separate configuration.

Release checks open both extracted archive formats over localhost HTTP, nested hosting paths and `file://`. The checks cover app startup, compatibility addresses, the offline service worker and offline reloads.

Source: https://github.com/gynet/keewebx
