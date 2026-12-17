# KeeWebX Connect userscript

Authorize the unlocked KeeWebX App once, then choose matching accounts beside
login fields on other websites. A fresh lookup opens a temporary page to
connect to the authorized App. It closes after the App confirms the signed
handoff. If discovery fails and the App supports the local mailbox, Connect
can continue the lookup through the script manager's storage.
Choose an account to fill, or enable the optional single-match shortcut below.
Forms are never submitted automatically.

[Architecture and lifecycle](docs/messageport-connect.md)
· [Current connection flow and diagrams](docs/connection-architecture.md)
· [Technical analysis and failure timelines](docs/technical-analysis-0.6.21.md)
· [State and recovery audit](docs/state-and-recovery.md)
· [0.6.11 transport acceptance](docs/release-0.6.11.md)

## Install or upgrade

- [Install beta 0.6.39](https://beta.keewebx.app/connect-port/keewebx-connect.user.js?v=0.6.39)
- [Install production 0.6.32](https://keewebx.app/connect-port/keewebx-connect.user.js?v=0.6.32)
  · [Pinned 0.6.32 source](https://raw.githubusercontent.com/gynet/keewebx/userscript-v0.6.32/modules/extension/userscript/keewebx-connect.user.js)
  · [0.6.32 release notes](docs/release-0.6.32.md)

Connect 0.6.39 automatically recognizes both official App addresses,
`https://beta.keewebx.app/app` and `https://keewebx.app/app`. Opening either
address leaves your selected server unchanged. To switch, authorize Connect
in the tab you want all login websites to use.

1. Open the installer in Firefox or Chrome with Violentmonkey and confirm the
   installation or update. In Safari, choose **Tap to Install** in the Userscripts
   menu. Keep the filename `keewebx-connect.user.js` and only one enabled copy.
   Disable MessagePort Lab and old probes.
2. Allow the script manager on your KeeWebX site and your login websites.
   Save any vault edits, then reload the App and login tabs.
3. Unlock your vault in the KeeWebX tab you want to use. Open
   **Extensions → KeeWebX Connect** and turn on **Allow browser extension connections**.
   Choose **Authorize Connect** in the same settings view.
   Allow account listing when prompted.
4. Keep the authorized tab open. On a login website, tap the key beside a
   login field and select an account. Allow the temporary popup if Safari asks.

Saved authorization resumes after a reload with the same vault permissions.
If you disconnect, authorize again. If a lookup fails, retry or choose
**Reconnect to existing tab** in **Connection**.

## Everyday use

In KeeWebX, open **Extensions → KeeWebX Connect** to authorize or disconnect
this tab and view the optional local connection log. Older App builds without
the settings integration still show a movable key in the App.

The key appears beside a recognized visible login field. Search boxes, newsletter
fields, verification codes and new-password forms do not display it. Dynamic login
forms are detected when they open; hiding or removing the form hides the key.
The KeeWebX App keeps its own Connect settings entry.

In Userscripts on iPhone and iPad, tapping the key starts an account lookup for
the selected login field or the detected field beside the key. Selecting a match
uses the same authenticated session. On other platforms, the key starts a lookup
after selecting a field and runs a connection test when the detected field has no
selection. Loading a page or detecting a form does not start a connection.

In **Connection**, enable **Fill a single matching account automatically** to skip
selection when exactly one account matches a trusted lookup. This optional switch
is off by default and saved in the script's private preferences. Reloaded websites
read the saved choice. Multiple matches always show the account list; no match
never fills. Disabling it restores manual selection. The App still matches URLs
and checks current vault permissions before any fields are returned. Filling never
submits the form and never happens just because a page loads.

The panel uses shared Preact components from
[`ui-kit/connect`](../../../../core/ui-kit/src/connect/README.md). Presentation, account
summaries and callbacks are independent of GM and browser-extension APIs; the
Userscript provides storage, trusted-event handling and login-field positioning.

A renamed script has a separate manager storage namespace and cannot reuse the
original filename's identity. For self-hosting, publish the built `connect-port/`
directory beside the App assets and save the App's full HTTPS address in the
script's Connection tab before authorizing it.

## Recovery and lifecycle

Firefox can hide the Service Worker API from Violentmonkey. When that happens,
Connect uses the script manager's local mailbox for signed messages and encrypted
account data. Keep the authorized App tab open. A dedicated worker holds the
browser lock while Connect updates the selected tab. It receives only the lock
name and a release signal.

The handoff worker finds the explicitly authorized App boot. A browser-held
main-window lock does not select a Connect destination. Port signatures and the
encrypted protocol still enforce identity, website origin and vault permissions.
Websites refresh saved authorization on return and on manager change events;
connection actions wait until that read completes. A failed settings refresh
blocks new setup while an existing signed connection can finish its request.
Remote diagnostics and support-command polling were removed in 0.6.11.

A fresh lookup tries a direct handoff on iPhone, iPad and desktop. If Connect
recovers through the local mailbox, a verified reply can retain that transport
for the same page and grant for up to 30 seconds. Navigation, grant changes and
a delivery failure clear that choice. In iOS Userscripts, the lookup waits for
the website to be visible before requesting accounts after handoff.
No port, account data or session is reused across operations. Every lookup
creates new encryption keys and obtains a fresh account list. Expired
responses are ignored; credential deadlines and permission checks are unchanged.


Keep the original App tab open. **Test connection** checks its signed response
without reading credential fields. **Reconnect to existing tab** rebuilds a port
to that App. During a direct lookup, the temporary page can independently
verify the App's signed receipt and close. If Safari keeps it open, close
the temporary page and return to the login website. On iPhone and iPad an
authenticated lookup waits up to a minute for that return.

If direct setup falls back to the local mailbox, the panel explains how to
resume a lookup that is still waiting. Visit the existing App tab once if
needed, then return to the website within one minute.
The original lookup continues after return. Closing the panel cancels the request.

| Event | Result |
|---|---|
| Temporary page closes or handoff worker stops | Established direct ports continue |
| A new lookup or test starts | Fresh authenticated session over the selected transport |
| Website is hidden | Delivery depends on browser scheduling; a past reply is not proof of current liveness |
| Website refreshes, navigates or closes | The old operation ends and the next document starts a new connection |
| App refreshes or closes | All old ports stop; reconnect to the selected App |
| A cached App returns before primary ownership is ready | Its approved receiver resumes after ownership is established |
| Database locks | Credential operations stop; the transport can remain connected |
| Connect is revoked or the selected App changes | Old connections and in-flight operations are invalidated |
| Port is idle for ten minutes | It is reclaimed; the next trusted action rebuilds it |
| Account list is older than 120 seconds | Find accounts again before filling |

Closing the panel, navigation, changed form targets and switching away during
an actual fill cancel that operation. Each website has a separate physical
port. The existing App bridge runs one encrypted account-selection session at
a time; a fresh lookup replaces old handles, and busy requests fail safely.
Database permissions remain independently revocable in browser extension settings.

Lookups and selections display their current stage and use a 30-second operation
budget. The local recovery window is separate from account and fill deadlines.
Closing the panel cancels pending work, including the key toggle. Current
Apps can recover a lost request or reply using the original execution ID and
encrypted receipt; the same field query is never executed twice. Receipt reuse
rechecks current App permissions and is limited to the original session, port,
request and deadline. When upgrading from before 0.6.3, save pending edits and
reload both the App and script to load that receiver capability. The UI uses the same direct protocol and receiver capabilities.

## Transport and security

The [architecture guide](docs/messageport-connect.md) describes the handoff and
checks. The helper and narrowly scoped service worker only discover the selected
App and transfer a MessagePort. They never become password servers. Signed
requests and the existing encrypted Connect protocol run directly on the port.
There is no remote relay server and no GM request polling in the direct path.

The App pins the browser-observed HTTPS site origin. It alone matches primary
and additional entry URLs, including the leading `www.` alias, and checks vault
permissions, current entry URLs and temporary handles before returning selected
fields. The Userscript decrypts the selected Connect response and checks the
current page and form targets before filling. It contains no independent matcher.

GM storage holds the script identity, address and public routing metadata.
Foreground setup caches the selected App and keys before opening the helper.
The App uses a synchronous same-origin selection marker containing only the
public host ID, committed under the existing Web Lock. It checks that selection
before and after asynchronous work, without awaiting background extension
storage. Changing the selected App or revoking access cannot publish a late
credential response. The short-lived local mailbox carries signed packets and
encrypted wire payloads. Both transports still require the selected App to
process the request.

## Local connection logs

In Connection log, enable **Record local connection events** in each affected
tab before reproducing a failure. **Copy connection log** includes up to 300
in-memory events with request IDs, port lifecycle and rejection reasons.
The recording preference is saved for future tabs and reloads; only this boolean
is persisted. Turn logging off or reload to clear the current tab's events. No logs are uploaded; credentials,
field contents and website addresses are excluded. In the updated New App, the
export also includes up to 100 passive page-receiver events. Their timestamps
can be compared with userscript callback entry to locate delayed discovery.
This observer never consumes, starts, closes or replies on connection ports.

## Reading and building the script

The [installer](keewebx-connect.user.js) keeps function names and file headings.
For the original TypeScript, start with [website actions](src/simple-connect.ts),
[App authorization](src/app-authorization.ts), [settings](src/app-settings.tsx)
and [form filling](src/form-targets.ts). Both builds bundle their dependencies
locally and request the same permissions.

The default build updates the readable installer. For a smaller file, run
`bun extensions/connect/client/userscript/build-connect.ts --compact` from the
repository root. The result is `extensions/connect/client/userscript/dist/compact/keewebx-connect.user.js`.
Install just one version.

## Verification

```sh
bun extensions/connect/client/userscript/build-connect.ts
bun test extensions/connect/client/userscript/tests/app-authorization-cancel.test.ts extensions/connect/client/userscript/tests/operation.test.ts extensions/connect/client/userscript/tests/reply-receipt.test.ts extensions/connect/client/userscript/tests/app-bridge-receipt.test.ts extensions/connect/client/userscript/tests/native-hello-retry.test.ts extensions/connect/client/userscript/tests/port-auth.test.ts extensions/connect/client/userscript/tests/port-worker.test.ts extensions/connect/client/userscript/tests/relay-close.test.ts extensions/connect/client/userscript/tests/direct-ports.test.ts extensions/connect/client/userscript/tests/native-connect.test.ts extensions/connect/client/userscript/tests/connect-mailbox.test.ts extensions/connect/client/userscript/tests/connector-return.test.ts extensions/connect/tests/website-matching.test.ts
extensions/connect/client/node_modules/.bin/tsc --project extensions/connect/client/userscript/tsconfig.json
bun run --filter @keewebx/ui build
```

Serve the built assets and run browser acceptance with Playwright Chromium:

```sh
KEEWEBX_E2E_PORT=8085 bun e2e/serve-app.ts
```

```sh
KWX_APP_SERVER=http://127.0.0.1:8085 node extensions/connect/client/userscript/tests/port-connect.mjs
KWX_FOCUS_IOS_LOCAL=1 KWX_APP_SERVER=http://127.0.0.1:8085 node extensions/connect/client/userscript/tests/port-connect.mjs
KWX_BLOCK_HELPER_CLOSE=1 KWX_APP_SERVER=http://127.0.0.1:8085 node extensions/connect/client/userscript/tests/port-connect.mjs
KWX_APP_GM_BLOCK=1 KWX_APP_SERVER=http://127.0.0.1:8085 node extensions/connect/client/userscript/tests/port-connect.mjs
KWX_APP_SERVER=http://127.0.0.1:8085 node extensions/connect/client/userscript/tests/native-connect.mjs
node extensions/connect/client/userscript/tests/relay-lifecycle.mjs
```

The production-port fixture uses the exact installer in Chromium extension
isolation, real encrypted KDBX, native consent, and browser-owned service-worker
clients and transferred ports. A disposable TLS proxy serves the actual built
assets at the configured HTTPS origin. A separate run blocks App-side GM reads
after authorization. The older native/mailbox suite explicitly masks the new
capability in its fixture to retain coverage of that compatibility path.

The MessagePort Lab has been retired. Its [historical release](https://github.com/gynet/keewebx/releases/tag/messageport-poc-v0.1.2)
records the original iPhone Safari transport test, in which two websites
reached the hidden App after their helpers closed. Full autofill on a physical
iPhone, long suspension, and communication with standalone Home Screen PWAs
still require acceptance. iOS may require a manual visit to an existing App tab;
a port cannot force a suspended page to run.
