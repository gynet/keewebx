# WebDAV with browser sign-in

Enable this option if you normally sign in on a separate web page before you can reach your WebDAV server. Leave it off if the WebDAV username and password are enough. The choice applies to one connection.

## Connect a vault

1. Open **WebDAV**. Enter the full HTTPS file address, such as `https://dav.example.com/vaults/home.kdbx`, and your WebDAV credentials.
2. Check **Also sign in through your browser**. **Sign-in URL** defaults to `https://dav.example.com/`. If your administrator provides a protected landing page, use its address instead. It must use the same HTTPS host and port as the file. Leave out credentials, query parameters and fragments.
3. Choose **Open sign-in page**. Complete the sign-in and any MFA prompts in the new tab. If the tab stays closed, open the URL manually in the same browser profile.
4. Return to KeeWebX and choose **Check and continue**. KeeWebX reads the remote file and checks its KDBX header. Enter the vault’s master password only in KeeWebX to unlock it locally.

When you use **Save to WebDAV** from a local vault, the same option appears before **Check destination**. Some gateways hide files by returning a 404. If you expect a file to exist but KeeWebX offers to create one, check your access first. Creating a file requires separate confirmation and a conditional upload.

## If sync stops

Choose **Sign in again** if shown, then **Check and resume sync**. KeeWebX checks the remote version before sending changes. If the remote file also changed, the usual merge rules apply. Opening the sign-in tab alone never retries a write.

If sync still fails, keep the tab open and use **Download KDBX** in Database settings to make an encrypted backup. Check whether the app has saved a local copy before closing the tab. A failed connection can also mean the file moved, permissions changed, or the server is offline.

## Server and browser requirements

The gateway must accept a browser-managed session cookie and pass WebDAV credentials through to the server. Keep the login page and all vault paths, including temporary files, under the same access policy. Use a protected landing page that can redirect to your identity provider. DAV requests themselves must reach the file directly. KeeWebX rejects redirects and HTML login pages on file requests.

| Where KeeWebX and WebDAV run | What to check |
| --- | --- |
| One HTTPS origin | Serve the app and DAV under separate paths. Make sure the session cookie covers the DAV path. |
| `vault.example.com` and `dav.example.com` over HTTPS | These are different origins on the same site. Configure credentialed CORS for the exact app origin. |
| `keewebx.app` and `dav.example.com` | This is cross-site. In addition to CORS, the cookie usually needs `SameSite=None; Secure`. Browsers may still block or partition it. If login succeeds but the file check fails, try hosting the app on the same site as WebDAV. |

For a different origin, allow the app’s exact origin, send `Access-Control-Allow-Credentials: true`, and answer preflight requests without cookies or authentication. Require authentication for the actual file operations. Expose a strong `ETag` and preserve the conditions on writes. Keep browser privacy protections enabled.

If **Check and continue** fails, open **WebDAV connection help**. Compare the displayed origin with the one your server allows. A rule for `https://keewebx.app` does not cover `https://beta.keewebx.app`. Check the response headers on both `OPTIONS` and `GET`. **Test again** uses your current browser session and WebDAV credentials to read the file signature. It does not save changes.

The browser manages the session. KeeWebX does not read or store the gateway cookie. The gateway can see WebDAV credentials when it terminates HTTPS. Use a dedicated, limited WebDAV account and a scoped app password where available.

For a worked example, see [Cloudflare Access and Tunnel with WebDAV](cloudflare-access.md). Gateway policies and browser cookie behavior vary. Test the connection, saving and session recovery with a disposable vault before relying on it.
