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
