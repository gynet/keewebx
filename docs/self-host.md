# Self-host KeeWebX

Download the Web ZIP or TAR.GZ archive from [Releases](https://github.com/gynet/KeeWebX/releases) and verify its accompanying SHA-256 checksum. Beta Web builds use `keewebx-web-`. Stable v0.4 builds use `keewebx-new-`. Extract the complete archive and double-click **index.html**. Both archive formats contain the app, offline assets and license notices.

Self-hosted releases and local HTML have no app update checker or automatic updater. To update a static deployment, download a new release and replace the complete directory. Keep an encrypted KDBX backup. Existing bookmarks and app addresses using `next.html`, `classic.html`, or `classic/index.html` open the current interface. Upgrading in place keeps browser-stored vaults on the same origin.

For the original layout, use the standalone Classic archive from [v0.4.12](https://github.com/gynet/keewebx/releases/tag/v0.4.12). Open an exported encrypted KDBX copy when moving between hosting locations.

You can also serve the extracted directory with any static HTTP server, including under a nested path. For local use with [Node.js](https://nodejs.org/en/download) installed, run this command from the extracted directory.

```sh
npx http-server . -a 127.0.0.1 -p 8080
```

Open `http://127.0.0.1:8080/`. HTTPS and local loopback addresses enable offline caching and browser APIs that require a secure context. Browser and authenticator support determines passkey availability.

On `file://`, the app reads its assets directly from the extracted directory. It does not contact `keewebx.app` or its subdomains, register a service worker, or check for updates. Configured WebDAV synchronization and other external services remain available. Website icons are downloaded directly instead of through an app server. Serve KeeWebX on localhost when your WebDAV server needs a specific app origin. Download a newer archive separately to update. Enable “Allow access to file URLs” in Chromium's extension settings if you use extension autofill with local files. Keep all files in the archive together.

Browser storage is not a backup. Keep an encrypted KDBX copy outside the browser before clearing site data or moving to a different origin. Remote storage and browser extensions require separate configuration.

## KeeWebX Mesh on restricted networks

Leave **Direct only** selected if your devices can connect. If they cannot find each other, check that both devices can reach a common discovery relay. TURN helps when devices can find each other but the network blocks a direct WebRTC connection.

For builds with **Custom TURN**, you can use a coturn server or a provider that issues compatible temporary credentials. This also works in local HTML when the browser supports WebRTC and the network is available.

1. On both devices, enable KeeWebX Mesh and open **Advanced settings → Custom TURN**.
2. Choose the same provider type and server URL on both devices. Use an explicit transport, such as `turn:turn.example.org:3478?transport=udp`, `turn:turn.example.org:3478?transport=tcp` or `turns:turn.example.org:443?transport=tcp` for TLS.
3. Obtain a temporary username and password for each device. The username starts with a Unix expiry timestamp in seconds, within the next 24 hours, optionally followed by `:id`. Use the generated password. Keep the server’s signing secret on the server.
4. Select **Apply and allow TURN in this tab** on each device. Check **Network diagnostics** for the actual connection path. The devices can still connect directly.

The TURN operator can see IP addresses, traffic volume and timing. The server forwards encrypted WebRTC traffic and the KDBX file stays encrypted. Bandwidth counts toward your server or provider quota. KeeWebX does not switch to a different provider automatically.

**Stop TURN** ends permission for all connections in that tab. Locking, closing the page or reaching the expiry time also ends local use. A copied credential may still work elsewhere until the server revokes it or it expires.

## WebDAV cross-origin access

If a gateway requires a separate sign-in, follow the [browser sign-in guide](webdav-browser-sign-in.md). It covers session cookies, credentialed CORS and recovery.

If the file is on a different origin, KeeWebX needs permission from the WebDAV server to read it. When the browser blocks a connection, open **WebDAV connection help**, choose your server, and copy the configuration for your app's origin. The origin includes the scheme, hostname, and port. For example, a GitHub Pages app at `https://gynet.github.io/keewebx/` uses `https://gynet.github.io`.

Apply the configuration only to the DAV endpoint and keep its existing authentication. The browser sends an unauthenticated `OPTIONS` request first. The server should answer that request directly and send the same allowed origin on authenticated responses, including errors. KeeWebX needs the server's strong `ETag` for safe overwrites. Expose it to the browser along with `Last-Modified`.

After updating the server, choose **Test again**. KeeWebX checks that it can reach the file with your WebDAV credentials. Then close the help and unlock the vault. For an app opened from a local HTML file, use the localhost command above to give it a specific origin.

- [Nextcloud WebDAV addresses and app passwords](https://docs.nextcloud.com/server/latest/user_manual/en/files/access_webdav.html)
- [Apache response headers](https://httpd.apache.org/docs/2.4/mod/mod_headers.html)
- [Nginx response headers](https://nginx.org/en/docs/http/ngx_http_headers_module.html)
- [Synology WebDAV Server](https://kb.synology.com/en-us/DSM/help/WebDAVServer/webdav_server?version=7)

Release checks open both extracted archive formats over localhost HTTP, nested hosting paths and `file://`. The checks cover app startup, compatibility addresses, the offline service worker and offline reloads.

Source: https://github.com/gynet/keewebx
