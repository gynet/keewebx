Release notes
-------------

##### v1.0.5
- Wait for the configured KeeWebX page to load when a tab needs to reopen, including self-hosted pages that require a server sign-in.
- Fill an unambiguous visible login form from the toolbar. When a page has several password fields, select the field you want to fill.

##### v1.0.4
- Add experimental KeeWebX Connect for iOS Safari with Userscripts, using native linked-window messaging and the existing encrypted protocol and permissions.
- Share form filling helpers and allow the protocol runtime to run without desktop extension APIs.
- Keep setup and troubleshooting available in the options page before connecting, including the separate Userscripts workflow.
- Include the standalone userscript and checksums with extension release artifacts. iPhone autofill and long-term background operation require native verification.

##### v1.0.1 (TBD)
`-` fix: allow `https://`, `file://`, and `http://localhost|127.0.0.1|::1` as KeeWeb URL so the v0.1.0 self-host bundle works (#issue-TBD)
`-` fix: convert URL to match pattern before calling `chrome.permissions.contains` — Firefox strict-rejected concrete URLs, blocking the autofill permission flow
`-` i18n: `optionsWebConnectionKeeWebUrlNotHttps` -> `optionsWebConnectionKeeWebUrlDisallowedScheme`

##### v1.0.0 (TBD)
* Add verify workflow and specify node version by @HarlemSquirrel in https://github.com/keeweb/keeweb-connect/pull/53
* Bump node to 18 by @HarlemSquirrel in https://github.com/keeweb/keeweb-connect/pull/57
* Ci publish firefox by @HarlemSquirrel in https://github.com/keeweb/keeweb-connect/pull/55
* Manifest v3 by @HarlemSquirrel in https://github.com/keeweb/keeweb-connect/pull/61
* Manifest V3 fixes by @HarlemSquirrel in https://github.com/keeweb/keeweb-connect/pull/62
* Fix Google Chrome Manifest v3 compatibility by @gocom in https://github.com/keeweb/keeweb-connect/pull/65

##### v0.3.7 (2021-08-07)
`-` fix #17: user-defined keyboard shortcuts
`+` new languages: de, cs, es, uk, zh-TW

##### v0.3.6 (2021-05-12)
`-` fix #13: better input event simulation

##### v0.3.5 (2021-05-10)
`+` new languages: FR, PL
`-` auto-fill on sites without forms, such as aliexpress
`-` native messaging host: support for old macOS starting 10.11

##### v0.3.4 (2021-05-09)
`-` returning to the webpage after auto-filling OTP and other fields
`-` generating `change` event for websites not accepting credentials

##### v0.3.3 (2021-05-08)
`+` new languages: zh-CN
`-` fixed native messaging host file mode

##### v0.3.2 (2021-05-07)
`+` first build ready for the macOS App Store
`*` versioning change

##### v0.3.1 (2021-05-06)
`+` Microsoft Edge extension

##### v0.3.0 (2021-05-04)
`+` new languages: NL, JA

##### v0.2.0 (2021-05-02)
`!` MVP
