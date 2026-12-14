# WebDAV behind Cloudflare Access

KeeWebX can use a browser sign-in to reach a protected WebDAV server. Turn it on only for connections that need it. You manage the domain, identity provider, Access policy, and WebDAV server. KeeWebX needs no backend or service token.

| Step | What it does |
| --- | --- |
| Sign in to Cloudflare Access | Your identity provider checks who can reach the server. The browser manages the session cookie. |
| Connect to WebDAV | The server checks the username and password for your vault folder. |
| Unlock the vault | KeeWebX uses the master password and any key file locally to decrypt the KDBX. |

## Check your browser setup first

For example, an app at `https://keewebx.app/app` fetching `https://dav.example.com/vaults/home.kdbx` is **cross-site**. The server must allow the app's exact origin, and the browser must be allowed to send the Access cookie with a cross-site request. A successful sign-in in a separate tab proves only that the top-level tab can reach the server.

- Cross-site cookies generally need `SameSite=None` and `Secure`. Privacy protections can still block or partition them. CORS cannot override cookie policy.
- If the browser blocks the cookie, host KeeWebX at `https://vault.example.com` next to `https://dav.example.com` (same site, different origins, still needs CORS). Another option is to serve the app and a dedicated WebDAV path on one HTTPS origin. Keep browser privacy protections enabled.
- Use a trusted HTTPS app origin. A local HTML file can have an opaque origin. Never allow `null` or a wildcard to give a web page access to your vault.

## Set up a private WebDAV origin

Start with a disposable encrypted test vault. Keep a separate backup before opening a working vault.

1. **Limit server access.** On a Synology NAS, enable HTTPS in WebDAV Server and create a dedicated non-admin user with access only to a test folder. Allow the file operations required for staged saves. Keep DSM, the DAV port and the reverse proxy off the public internet.
2. **Create the Access application before publishing the route.** In Cloudflare Zero Trust, add a self-hosted application for the dedicated hostname `dav.example.com`. Allow only the intended identities and require MFA through your identity provider. Protect the sign-in page, the vault folder and all temporary and destination paths with the same policy. Avoid overlapping applications and public bypass rules.
3. **Provide a landing page.** Serve a small static page at `https://dav.example.com/sign-in` behind that policy. It can simply say “Signed in. Return to KeeWebX.” It needs no scripts, credentials or database links. Keep WebDAV Basic authentication on the DAV path. The sign-in URL must use the same HTTPS host and port as the file.
4. **Configure the origin proxy.** Use the CORS settings below if the app is on another origin. Preserve DAV request headers, strong entity tags and conditional writes. Disable response caching for the vault path.
5. **Publish only the protected hostname.** Create a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/) and run its connector on a trusted device that can reach the proxy. Map the hostname to the proxy over verified HTTPS. Use a certificate with the correct origin server name and a trusted CA. Keep the tunnel credential on that device. Do not open an inbound router port.
6. **Check the boundary.** Without an Access session, a direct request for the test file must return a challenge or denial, never the file. After sign-in, the DAV path must still require its own credentials. Check that a user outside the allow policy cannot read or write the file.

Cloudflare terminates HTTPS at its edge. It can see request paths, WebDAV authentication headers and encrypted file bytes. Use a scoped DAV app password if available. Keep credentials, cookies and request bodies out of logs. The KDBX master password belongs only in the vault unlock form.

## Configure credentialed CORS

For the example above, the allowed origin is `https://keewebx.app`, without `/app` or a trailing slash. If you opened [Beta](https://beta.keewebx.app/app), use `https://beta.keewebx.app` instead. A rule for the main site does not cover subdomains. For a self-hosted app, use its own origin. If you allow multiple trusted origins, match the request against your allowlist and return only the matching origin with `Vary: Origin`. Never reflect arbitrary origins.

The browser sends **OPTIONS without credentials**. In the Access application's CORS settings, use **Bypass OPTIONS requests to origin** and let the proxy answer preflight directly. Keep Access enabled for every method that reads or changes data. Check that your proxy supports `MOVE` and its headers before relying on a preset.

An example for an existing Nginx DAV location follows. Put these directives in the scoped location that already proxies `/vaults/` to your DAV server. Have one layer own the CORS headers. Remove duplicate upstream CORS headers and preserve any existing security headers when adding Nginx `add_header` directives.

```nginx
add_header Access-Control-Allow-Origin "https://keewebx.app" always;
add_header Access-Control-Allow-Credentials "true" always;
add_header Access-Control-Allow-Methods "GET, HEAD, PUT, MOVE, DELETE, OPTIONS" always;
add_header Access-Control-Allow-Headers "Authorization, Cache-Control, Content-Type, Destination, Overwrite, If, If-Match, If-None-Match" always;
add_header Access-Control-Expose-Headers "ETag, Last-Modified" always;
add_header Vary "Origin" always;
add_header Cache-Control "private, no-store" always;

if ($request_method = OPTIONS) {
    return 204;
}
```

Send the allowed origin and credentials headers on actual responses, including errors. The server must still enforce authentication and permissions. Preserve `Authorization` for DAV Basic authentication. Make sure the server recognizes the public HTTPS hostname in `Destination` and tagged `If` conditions. Never remove an overwrite condition to get around a proxy error.

## Connect from KeeWebX

1. Open **WebDAV**, enter the HTTPS file URL and your WebDAV credentials, then check **Also sign in through your browser**.
2. Set **Sign-in URL** to the protected landing page, such as `https://dav.example.com/sign-in`. Select **Open sign-in page** and complete any MFA challenge in the new tab.
3. Return to KeeWebX and select **Check and continue**. This read-only check looks for a KDBX header. Only unlocking verifies the encrypted database.
4. Unlock the test vault, edit a test entry, save, and reopen the remote file from a fresh browser session. Confirm that the change reached the server. Test expiration and recovery before using the connection for important data.

## If sync stops

| Symptom | What to check |
| --- | --- |
| Login works in its own tab but the file check fails | Check the preflight and credentialed response headers, then cookie restrictions. Try a same-site deployment. |
| You see a sign-in page, redirect or access denial | Sign in again. Verify your Access policy, the protected paths and the DAV permissions. A 403 can also mean the account lacks permission. |
| The server reports invalid credentials | Check the WebDAV username and password separately from Access and the KDBX master password. |
| Reading works but saving fails | Check folder permissions, `ETag`, conditional requests, temp file creation and `MOVE`. A failed precondition can indicate another client changed the vault. |

If sync pauses, **keep the tab open**. Check the save notice for where your changes are stored. Download an encrypted KDBX backup before clearing browser data or replacing files. Complete sign-in, return to the app and choose **Check and resume sync**. Review any conflicts. Signing in alone does not write to the server.

## Verification scope

Browser tests use a simulated Access session. They exercise credentialed WebDAV requests, session expiry and blocked cookies. A local test cannot certify a live Cloudflare policy, identity-provider MFA, a particular NAS or every browser's cookie behavior.

- [Cloudflare Access CORS configuration](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/cors/)
- [Access authorization cookies](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/)
- [Synology WebDAV Server](https://kb.synology.com/en-us/DSM/help/WebDAVServer/webdav_server?version=7)
- [Nginx response headers](https://nginx.org/en/docs/http/ngx_http_headers_module.html)
