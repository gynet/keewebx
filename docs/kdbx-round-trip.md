# Take a browser copy back to your desktop

When the sidebar says **Browser storage**, KeeWebX saves changes in that browser. Your original file on disk stays as it was. Use **Download KDBX** to take the edited copy with you.

## Try it with a sample file

1. Open a copy of a KDBX file. Leave **Link to local file** unchecked. Choose a sample entry with a small attachment, or add one under **Attachments → Add attachment**.
2. Choose **Edit**, change the title from *Trip plan* to *Train tickets*, and choose **Save**. If automatic saving is off, choose **Settings → Saving and content → Save now**. Wait for **Up to date**.
3. Open **Settings → Database**. Under the right vault, choose **Download KDBX**. Give the download a distinct name, such as `Travel-edited.kdbx`, or move it to a separate folder.
4. In KeePassXC, open the downloaded file. Find *Train tickets*, check its history for *Trip plan* and compare the attachment with the original.
5. To try the return trip, make a second copy called `Travel-return.kdbx`. Open that copy in KeePassXC, rename the entry to *Tickets collected* and save. In a fresh browser profile, open KeeWebX and select `Travel-return.kdbx` from disk.
6. Open *Tickets collected*. Choose **More → History** and use **Previous version** to check both earlier titles. Close history. Under **Attachments**, download the file and compare its contents.

Keep the original and both copies until you have checked the changes. With a different file, use its entry titles and available history.

## Recovery questions

### Why does the desktop still show the old title?

Check the full path of the file you opened. A recent-file shortcut can point to the original. If the edit is still visible in your browser, download a fresh copy and open that exact file on the desktop.

### What if the browser copy is gone?

Look for the last KDBX download or an independent backup. Open a copy and check its contents before continuing. Changes saved only in browser storage can be lost when the browser profile or site data is removed.

### How do I check an older title without changing anything?

Use **More → History** and select a version, then choose **Close History**. Entry history depends on which versions the file retains. It cannot recreate a missing database file.

## Recovery tools in the development checkout

These options require the local version history extension or the companion tool. The release results below cover the ordinary KDBX download and return trip.

### Can I keep a version from before I paused syncing?

For a browser copy with saved versions, open **Extensions → KeeWebX Mesh → Local version history**. Choose **Download branch** to keep the file at the end of a branch. This also works when only one branch remains. A later edit made while paused can still be in your browser copy, so download that copy separately.

If the button says **history incomplete**, the file is available but some earlier versions are missing. You can download the last available file on each such branch. It stays separate from complete branches until the missing versions arrive. Downloading does not change the open file or confirm an upload.

### Can another editor help restore missing versions?

Both editors need to join the same shared catalog. Device pairing leaves catalog membership unchanged.

On each device, open **Extensions → KeeWebX Mesh → Shared history catalog**. If both devices already appear as editors, skip setup. Each browser can belong to one catalog.

1. On the first device, choose **Create catalog and invite** or **Invite editor**. Download the invitation or show the code to the other editor.
2. On the second device, choose **Join with catalog invitation** and select the file or a photo of the code. Keep both pages visible. The invitation expires after ten minutes.
3. Compare the codes on both screens. If they match, choose **Codes match. Add editor** on the first device.
4. Choose **Finish setup** on both devices. If you reload after approval, reopen **Shared history catalog** on both devices and finish the pending invitation before it expires.

Once both editors are listed, choose which history to share.

1. On the device that created the complete branch, open **Extensions → KeeWebX Mesh → Local version history**. The current saved file must match the tip of that branch. All its versions must come from this device.
2. Check the version count and choose **Share branch history**. This prepares the current branch and its earlier versions for other editors in the catalog. Other branches stay local. You can prepare the copies offline.
3. Bring both devices online. In **Shared history catalog** on each device, find the other editor and choose **Repair version history**. Paired editors can also use this action under **Paired devices**. The receiver fills gaps in its history and keeps its current file.

If interrupted, reopen **Local version history** to see how many copies remain to prepare. Completed copies survive a restart. Choose **Share branch history** again to include later saves.

### I have a local revision store. Which file should I export?

[List the stored versions](../companions/headless/STORAGE.md#find-a-vault-and-select-a-revision) first. When the history is complete and has one tip, [export it](../companions/headless/STORAGE.md#export-a-stored-file) to a new file. For multiple branches, export each by its revision ID to a separate file and compare the contents. Keep all candidates while any parent versions are missing.

## What the automated check covers

The [round-trip test](../e2e/core/next-kdbx-roundtrip.spec.ts) uses synthetic KDBX 4.0 and 4.1 files. It checks the browser download with the KeePassXC command-line reader, edits a separate copy and reopens it in a fresh browser context. It compares titles, entry history, attachment bytes and the untouched download.

We checked both `keewebx-new` archives from [KeeWebX v0.4.19](https://github.com/gynet/KeeWebX/releases/tag/v0.4.19) on Linux with KeePassXC CLI 2.7.10. Each passing combination covered both KDBX 4.0 and 4.1.

| How KeeWebX opened | Firefox 148 | Chromium 156 |
| --- | --- | --- |
| Open the extracted `index.html` offline | ZIP and TAR.GZ passed | Local file access blocked by the test environment |
| Serve the extracted directory on this computer | ZIP and TAR.GZ passed | ZIP and TAR.GZ passed |

The desktop GUI and other readers need separate checks. See [how to test an extracted release](../e2e/README.md#test-an-extracted-web-release) to repeat these checks.

To test a **development build**, install the [development dependencies](../README.md#development), the two Playwright browsers and KeePassXC CLI. From the repository root, run the following commands.

```sh
KEEWEBX_KEEPASSXC_CLI="$(command -v keepassxc-cli)" || exit 1
export KEEWEBX_KEEPASSXC_CLI
bunx playwright test e2e/core/next-kdbx-roundtrip.spec.ts --project=chromium --project=firefox
```

Expect four passing cases. Without the CLI setting, Playwright skips these cases.
