# KeeWebX Extension SDK

Create theme packs with JavaScript and Node.js 20 or later. KeeWebX imports the resulting `.kwx.json` file from **Settings → Extensions → Browse**.

The preview SDK is available from a KeeWebX source checkout. Build and pack it with Bun and npm.

```sh
bun run --filter @keewebx/sdk build
cd modules/extension-sdk
npm pack
```

Install the SDK tarball in a Node.js project and create a theme.

```sh
npm install /path/to/keewebx-sdk-0.1.0.tgz
npx --no-install kwx init artist.my-theme
npx --no-install kwx check
npx --no-install kwx preview
npx --no-install kwx pack
```

Edit `extension.mjs` to change the theme. Each pair provides six hex colors for light and dark mode. The local preview uses sample entries. The app reads colors and package information from the exported JSON. Theme packages have no access to vault data or network APIs.

## Serve a signed theme directory

Generate an entry for each reviewed package with `kwx directory-entry <theme.kwx.json> <publisher>`. Collect the entries in a JSON document with `schemaVersion` set to `1`, an increasing integer `sequence`, `publishedAt` and `expiresAt` in Unix milliseconds, an `entries` array, and a `withdrawn` array of package SHA-256 digests.

Sign the document with the directory operator’s P-256 key. The command prints the public build setting.

```sh
npx --no-install kwx sign-directory index.json /offline/directory-key.pem catalog.json
```

Set `KEEWEBX_THEME_DIRECTORY_KEYS` to that JSON value when building the app. Serve `catalog.json` at `/extensions/catalog.json` on the app’s HTTPS origin. Serve each exact package at `/extensions/packages/<sha256>.kwx.json`. The app contacts the directory when someone chooses **Browse community themes**.
