import { expect, test, type Page } from '@playwright/test';
import * as kdbx from '../../core/db/lib';
import { mockLinkPicker } from './local-file-picker';
import { revisionFixture } from './revision-fixture';
import { activateVaultUtility } from './vault-utilities';
import { showBranches, verifyDownload } from './queue-forks';
import {
    addInvalidQueueRow, checkSaved, editEntry, historyRows, offlineEditor, openSyncPanel,
    reopen, stopControls, type OfflineEditor
} from './queue-editor';

// The fixture serves its own page on the app origin. Keep the app shell from intercepting it.
test.use({ serviceWorkers: 'block' });

test('unlinking a reopened local file makes its cached bytes the next edit baseline', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Requires the local file picker');
    await mockLinkPicker(page, 'Tasks.kdbx');
    const app = await offlineEditor(page);
    await reopen(page, app.password, 'Travel');
    const link = page.getByRole('checkbox', { name: 'Link to local file' });
    // The checkbox updates only after the asynchronous cache write commits.
    await link.click();
    await expect(link).toBeChecked();
    await expect(page.locator('.side__vault-location')).toHaveText('Linked local file');
    await reopen(page, app.password, 'Travel');
    await expect(link).toBeChecked();
    await link.click();
    await expect(link).not.toBeChecked();
    await expect(page.locator('#sync-state')).toHaveText('Saved in browser');
    await editEntry(page, 'Travel', 'After unlink');
    await expect(page.locator('#sync-state')).toHaveText('Saved in browser');
    await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
    const saved = await checkSaved(app, 'After unlink', 1);
    expect(saved.tasks).toEqual([saved.id]);
    await reopen(page, app.password, 'After unlink');
});

test('changing remote cache preferences preserves local history and queued edits through a link change',
    async ({ page, browserName }) => {
        test.skip(browserName !== 'chromium', 'Requires the local file picker');
        await mockLinkPicker(page, 'Tasks.kdbx');
        const app = await offlineEditor(page);
        await reopen(page, app.password, 'Travel');
        await editEntry(page, 'Travel', 'Before linking');
        await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
        const first = await checkSaved(app, 'Before linking', 1);
        const link = page.getByRole('checkbox', { name: 'Link to local file' });
        await link.click();
        await expect(link).toBeChecked();
        const pending = { queued: 1, receipts: 0, snapshots: 1 };
        expect(await historyRows(app)).toEqual(pending);

        await activateVaultUtility(page, 'Settings');
        await page.getByRole('tab', { name: 'Saving and content', exact: true }).click();
        const storage = page.getByRole('region', { name: 'Browser storage', exact: true });
        const toggle = storage.getByRole('checkbox', { name: 'Disable offline cache for remote vaults' });
        await toggle.check();
        await expect(storage.getByRole('status')).toContainText('Eligible cached copies were removed.');
        expect(await historyRows(app)).toEqual(pending);
        await toggle.uncheck();
        await expect(storage.getByRole('status')).toContainText('Remote offline caching is enabled.');
        await page.locator('#settings-back').click();

        await reopen(page, app.password, 'Before linking');
        await link.click();
        await expect(link).not.toBeChecked();
        expect(await checkSaved(app, 'Before linking', 1)).toEqual(first);
        await editEntry(page, 'Before linking', 'After unlinking');
        await expect(page.getByText('Queued uploads · 2', { exact: true }).first()).toBeVisible();
        const next = await checkSaved(app, 'After unlinking', 2);
        expect(next.parents).toEqual([first.id]);
        expect(next.tasks).toEqual([first.id, next.id].sort());
    });

function linkedBytes(page: Page) {
    return page.evaluate(async () => {
        const file = await (await navigator.storage.getDirectory()).getFileHandle('Tasks.kdbx');
        return [...new Uint8Array(await (await file.getFile()).arrayBuffer())];
    });
}

test('unlinking with a pending edit commits one browser version without rewriting the linked file',
    async ({ page, browserName }) => {
        test.skip(browserName !== 'chromium', 'Requires the local file picker');
        await mockLinkPicker(page, 'Tasks.kdbx');
        const app = await offlineEditor(page, { autoSave: false });
        await reopen(page, app.password, 'Travel');
        const link = page.getByRole('checkbox', { name: 'Link to local file' });
        await link.click();
        await expect(link).toBeChecked();
        await reopen(page, app.password, 'Travel');
        await expect(link).toBeChecked();
        const original = await linkedBytes(page);
        await editEntry(page, 'Travel', 'Save in browser');
        await expect(page.locator('#sync-state')).toHaveClass(/sync--pending/);
        await link.click();
        await expect(link).not.toBeChecked();
        await expect(page.locator('#sync-state')).toHaveText('Saved in browser');
        expect(await linkedBytes(page)).toEqual(original);
        expect(await historyRows(app)).toEqual({ queued: 1, receipts: 0, snapshots: 1 });
        const saved = await checkSaved(app, 'Save in browser', 1);
        expect(saved.tasks).toEqual([saved.id]);
        // An explicit relink in this session may now save the new copy.
        await link.click();
        await expect(link).toBeChecked();
        expect(await linkedBytes(page)).toEqual(saved.primary);
        await link.click();
        await expect(link).not.toBeChecked();
        await reopen(page, app.password, 'Save in browser');
        expect(await checkSaved(app, 'Save in browser', 1)).toEqual(saved);
    });

test('a clean link and unlink preserve the queued version as the parent of the next edit',
    async ({ page, browserName }) => {
        test.skip(browserName !== 'chromium', 'Requires the local file picker');
        await mockLinkPicker(page, 'Tasks.kdbx');
        const app = await offlineEditor(page);
        await reopen(page, app.password, 'Travel');
        await editEntry(page, 'Travel', 'Version A');
        await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
        const first = await checkSaved(app, 'Version A', 1);
        const link = page.getByRole('checkbox', { name: 'Link to local file' });
        await link.click();
        await expect(link).toBeChecked();
        await link.click();
        await expect(link).not.toBeChecked();
        await expect(page.locator('#sync-state')).toHaveText('Saved in browser');
        expect(await checkSaved(app, 'Version A', 1)).toEqual(first);
        await editEntry(page, 'Version A', 'Version B');
        await expect(page.getByText('Queued uploads · 2', { exact: true }).first()).toBeVisible();
        const second = await checkSaved(app, 'Version B', 2);
        expect(second.parents).toEqual([first.id]);
        expect(second.tasks).toEqual([first.id, second.id].sort());
    });

// Only one full app can be active in a profile. A second tab uses the
// production local save path against the same browser cache and queue.
async function saveInAnotherTab(app: OfflineEditor, first: Awaited<ReturnType<typeof checkSaved>>) {
    const db = await kdbx.Kdbx.load(Uint8Array.from(first.primary).buffer,
        new kdbx.Credentials(kdbx.ProtectedValue.fromString(app.password)));
    db.getDefaultGroup().entries[0].fields.set('Title', 'Saved in another tab');
    const writer = await app.other.context().newPage();
    try {
        await revisionFixture('state', new URL(app.other.url()).origin)(writer);
        await writer.evaluate(async ({ target, bytes }) => {
            const editor = await window.revisionState.editor({ target });
            try { await editor.commit(Uint8Array.from(bytes).buffer); }
            finally { editor.dispose(); }
        }, { target: app.target, bytes: [...new Uint8Array(await db.save())] });
    } finally { await writer.close(); }
    const second = await checkSaved(app, 'Saved in another tab', 2);
    expect(second.parents).toEqual([first.id]);
    return second;
}

async function pausedEditor(page: Page, linked = false) {
    const app = await offlineEditor(page, { autoSave: false });
    await reopen(page, app.password, 'Travel');
    await editEntry(page, 'Travel', 'First saved title');
    await page.keyboard.press('ControlOrMeta+s');
    await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
    const first = await checkSaved(app, 'First saved title', 1);
    const link = page.getByRole('checkbox', { name: 'Link to local file' });
    if (linked) {
        await link.click();
        await expect(link).toBeChecked();
    }
    await (await openSyncPanel(page)).uncheck();
    await reopen(page, app.password, 'First saved title');
    await expect(await openSyncPanel(page)).not.toBeChecked();
    await page.getByRole('button', { name: 'Back to vault', exact: true }).click();
    if (linked) await expect(link).toBeChecked();
    return { app, first, link };
}

test('a single saved branch remains downloadable after a different edit while paused', async ({ page }) => {
    const { app, first } = await pausedEditor(page);
    await editEntry(page, 'First saved title', 'Browser only');
    await page.keyboard.press('ControlOrMeta+s');
    await expect(page.locator('.command-status')).toContainText('Saved in browser');
    await reopen(page, app.password, 'Browser only');
    await showBranches(page, 1);
    const { panel } = stopControls(page);
    await expect(panel.getByRole('button', { name: 'Use newer version' })).toHaveCount(0);
    const unchanged = { queued: 1, receipts: 0, snapshots: 1 };
    expect(await historyRows(app)).toEqual(unchanged);
    await verifyDownload(page, first);
    expect(await historyRows(app)).toEqual(unchanged);
    await reopen(page, app.password, 'Browser only');
    await expect(await openSyncPanel(page)).not.toBeChecked();
});

test('a paused extension cannot overwrite a newer browser version saved in another tab', async ({ page }) => {
    const { app, first } = await pausedEditor(page);
    const second = await saveInAnotherTab(app, first);
    expect(second.tasks).toEqual([first.id, second.id].sort());
    await page.bringToFront();
    await editEntry(page, 'First saved title', 'Keep this stale edit open');
    await expect(page.locator('#sync-state')).toHaveClass(/sync--pending/);
    await page.keyboard.press('ControlOrMeta+s');
    const status = page.locator('.command-status');
    await expect(status).toContainText(/Could not save|Saved in browser/);
    expect(await checkSaved(app, 'Saved in another tab', 2)).toEqual(second);
    await expect(status).toContainText('Could not save');
    await expect(page.locator('#entry-title')).toHaveText('Keep this stale edit open');
});

test('unlinking an unsaved edit while paused saves locally when the browser file still matches',
    async ({ page, browserName }) => {
        test.skip(browserName !== 'chromium', 'Requires the local file picker');
        await mockLinkPicker(page, 'Tasks.kdbx');
        const { app, link } = await pausedEditor(page, true);
        const original = await linkedBytes(page);
        await editEntry(page, 'First saved title', 'Only in the browser');
        await expect(page.locator('#sync-state')).toHaveClass(/sync--pending/);
        await link.click();
        await expect(link).not.toBeChecked();
        await reopen(page, app.password, 'Only in the browser');
        expect(await historyRows(app)).toEqual({ queued: 1, receipts: 0, snapshots: 1 });
        expect(await linkedBytes(page)).toEqual(original);
    });

test('unlinking an unsaved edit while paused cannot replace a newer browser file from another tab',
    async ({ page, browserName }) => {
        test.skip(browserName !== 'chromium', 'Requires the local file picker');
        await mockLinkPicker(page, 'Tasks.kdbx');
        const { app, first, link } = await pausedEditor(page, true);
        const original = await linkedBytes(page);
        const second = await saveInAnotherTab(app, first);
        await page.bringToFront();
        await editEntry(page, 'First saved title', 'Keep this linked edit open');
        await expect(page.locator('#sync-state')).toHaveClass(/sync--pending/);
        await link.click();
        await expect(page.locator('.vault-file-link [role="alert"]')).toHaveText(
            'The browser copy changed. Reopen this vault before changing the linked file.');
        await expect(link).toBeChecked();
        await expect(page.locator('#entry-title')).toHaveText('Keep this linked edit open');
        expect(await checkSaved(app, 'Saved in another tab', 2)).toEqual(second);
        expect(await linkedBytes(page)).toEqual(original);
    });

test('an older tab cannot link over the browser version saved in another tab',
    async ({ page, browserName }) => {
        test.skip(browserName !== 'chromium', 'Requires the local file picker');
        await mockLinkPicker(page, 'Tasks.kdbx');
        const app = await offlineEditor(page);
        await reopen(page, app.password, 'Travel');
        await editEntry(page, 'Travel', 'First saved title');
        await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
        const first = await checkSaved(app, 'First saved title', 1);

        const second = await saveInAnotherTab(app, first);

        await page.bringToFront();
        const link = page.getByRole('checkbox', { name: 'Link to local file' });
        await link.click();
        await expect(page.locator('.vault-file-link [role="alert"]')).toHaveText(
            'The browser copy changed. Reopen this vault before changing the linked file.');
        await expect(link).not.toBeChecked();
        expect(await linkedBytes(page)).toHaveLength(0);
        expect(await checkSaved(app, 'Saved in another tab', 2)).toEqual(second);
        await reopen(page, app.password, 'Saved in another tab');
        await link.click();
        await expect(link).toBeChecked();
        expect(await checkSaved(app, 'Saved in another tab', 2)).toEqual(second);
    });

async function linkedEditor(page: Page) {
    await mockLinkPicker(page, 'Tasks.kdbx');
    const app = await offlineEditor(page);
    const link = page.getByRole('checkbox', { name: 'Link to local file' });
    await reopen(page, app.password, 'Travel');
    await editEntry(page, 'Travel', 'Keep my link');
    await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
    const saved = await checkSaved(app, 'Keep my link', 1);
    await link.click();
    await expect(link).toBeChecked();
    const original = await linkedBytes(page);
    await reopen(page, app.password, 'Keep my link');
    await expect(link).toBeChecked();
    return { app, link, saved, original };
}

test('a linked vault can stop its existing queue without unlinking or changing either saved copy',
    async ({ page, browserName }) => {
        test.skip(browserName !== 'chromium', 'Requires the local file picker');
        const { app, link, saved, original } = await linkedEditor(page);
        const { panel, stop, stopSync } = stopControls(page);
        await openSyncPanel(page);
        await expect(panel).toContainText('Manage linked file');
        await expect(panel).toContainText('Queued uploads · 1');
        await expect(panel).not.toContainText('Storage receipts for this version');
        await stopSync(false);
        expect(await checkSaved(app, 'Keep my link', 1)).toEqual(saved);
        await stopSync(true);
        await expect(stop).toHaveCount(0);
        await expect(panel).not.toContainText('Queued uploads');
        await expect(panel).toContainText('Manage linked file');
        await expect(page.getByLabel('Enable device sync')).toBeChecked();
        await reopen(page, app.password, 'Keep my link');
        await expect(link).toBeChecked();
        expect(await checkSaved(app, 'Keep my link', 1)).toEqual({ ...saved, tasks: [] });
        expect(await linkedBytes(page)).toEqual(original);
    });

test('a linked vault with an unreadable queue keeps its stop action without guessing a count',
    async ({ page, browserName }) => {
        test.skip(browserName !== 'chromium', 'Requires the local file picker');
        const { app, link, saved, original } = await linkedEditor(page);
        await addInvalidQueueRow(app);
        await openSyncPanel(page);
        const { panel, stopSync } = stopControls(page);
        await expect(panel.getByRole('alert')).toContainText('Could not update sync data');
        await expect(panel).not.toContainText('Queued uploads');
        await expect(panel).not.toContainText('Storage receipts');
        await stopSync(true);
        await expect(panel.getByRole('alert')).toHaveCount(0);
        await reopen(page, app.password, 'Keep my link');
        await expect(link).toBeChecked();
        expect(await checkSaved(app, 'Keep my link', 1)).toEqual({ ...saved, tasks: [] });
        expect(await linkedBytes(page)).toEqual(original);
    });

test('retrying an interrupted link removal only finishes the link and keeps the disk file',
    async ({ page, browserName }) => {
        test.skip(browserName !== 'chromium', 'Requires the local file picker');
        const { app, original } = await linkedEditor(page);
        await activateVaultUtility(page, 'Lock');
        await expect(page.locator('#password')).toBeVisible();
        // The browser file and the link are in distinct databases. Abort
        // the first link deletion after its request succeeds, before commit.
        const attempts = await page.evaluateHandle(id => {
            const calls = { primary: 0, link: 0 };
            const remove = IDBObjectStore.prototype.delete;
            IDBObjectStore.prototype.delete = function (key) {
                const request = remove.call(this, key);
                const db = this.transaction.db.name;
                if (db.endsWith('FilesCache') && key === id) calls.primary++;
                if (db.endsWith('LinkedLocalFiles') && typeof key === 'string' && ++calls.link === 1) {
                    request.addEventListener('success', () => this.transaction.abort());
                }
                return request;
            };
            return calls;
        }, app.target.id);
        const counts = () => app.other.evaluate(async id => {
            const { open } = window.revisionTest;
            const files = await open('FilesCache');
            const links = await open('LinkedLocalFiles');
            try {
                return { primary: (await files.keys(IDBKeyRange.only(id))).length, links: (await links.keys()).length };
            } finally {
                files.db.close();
                links.db.close();
            }
        }, app.target.id);
        const remove = page.getByRole('button', { name: 'Remove Tasks.kdbx from this browser', exact: true });
        await page.locator('.vault-row-wrap').hover();
        const [message] = await Promise.all([
            page.waitForEvent('dialog').then(async dialog => {
                await dialog.accept();
                return dialog.message();
            }),
            remove.click()
        ]);
        const alert = page.getByRole('alert').filter({ hasText: 'The browser copy of Tasks.kdbx was removed' });
        await expect(alert).toContainText('The browser copy of Tasks.kdbx was removed, but the link remains.');
        expect(message).toContain('local version history, recovery copies and queued uploads');
        expect(await counts()).toEqual({ primary: 0, links: 1 });
        expect(await historyRows(app)).toEqual({ queued: 0, receipts: 0, snapshots: 0 });
        expect(await linkedBytes(page)).toEqual(original);
        await page.locator('.vault-row').click();
        await expect(remove).toBeDisabled();
        await alert.getByRole('button', { name: 'Retry removing link' }).click();
        await expect(alert).toHaveCount(0);
        await expect(remove).toHaveCount(0);
        expect(await attempts.jsonValue()).toEqual({ primary: 1, link: 2 });
        await page.reload();
        await expect(page.locator('.vault-row')).toHaveCount(0);
        expect(await counts()).toEqual({ primary: 0, links: 0 });
        expect(await linkedBytes(page)).toEqual(original);
    });
