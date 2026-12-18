import { expect, test } from '@playwright/test';
import { buffer } from 'node:stream/consumers';
import * as kdbx from '../../core/db/lib';
import { mockLinkPicker } from './local-file-picker';
import { editEntry, historyRows, offlineEditor, openSyncPanel, reopen, stopControls, type OfflineEditor } from './queue-editor';
import { activateVaultUtility } from './vault-utilities';

test.use({ serviceWorkers: 'block' });

// Only one full app can run per profile. Use the actual browser
// storage adapter from a second page on the same origin.
async function removeBrowserCopy(app: OfflineEditor) {
    await app.other.evaluate(async id => {
        const cache = await window.revisionTest.open('FilesCache');
        try { await cache.remove(id); }
        finally { cache.db.close(); }
    }, app.target.id);
    expect(await historyRows(app)).toEqual({ snapshots: 0, queued: 0, receipts: 0 });
}

for (const linked of [false, true]) {
    test('removing a ' + (linked ? 'linked' : 'browser') + ' vault clears stale queue details in the other editor',
        async ({ page, browserName }) => {
            test.skip(linked && browserName !== 'chromium', 'Requires the local file picker');
            if (linked) await mockLinkPicker(page, 'Tasks.kdbx');
            const app = await offlineEditor(page);
            await reopen(page, app.password, 'Travel');
            await editEntry(page, 'Travel', 'Kept in the open editor');
            await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
            if (linked) {
                const link = page.getByRole('checkbox', { name: 'Link to local file' });
                await link.click();
                await expect(link).toBeChecked();
            }

            await openSyncPanel(page);
            const { panel, stop } = stopControls(page);
            await expect(panel).toContainText('Queued uploads · 1');
            await expect(stop).toBeEnabled();
            if (!linked) {
                await expect(panel).toContainText('Storage receipts for this version · 0 of 1');
                await panel.locator('summary').filter({ hasText: 'Local version history' }).click();
                await expect(panel).toContainText('Saved versions · 1');
            }

            await removeBrowserCopy(app);
            // No reload, visibility change or user action in the open editor.
            await expect(panel.getByRole('alert')).toContainText('The browser copy is missing.');
            await expect(panel).not.toContainText('Queued uploads');
            await expect(panel).not.toContainText('Storage receipts');
            await expect(panel).not.toContainText('Local version history');
            await expect(stop).toHaveCount(0);
            await page.getByRole('button', { name: 'Back to vault', exact: true }).click();
            await expect(page.locator('.entry-row').filter({ hasText: 'Kept in the open editor' })).toBeVisible();
        });
}

test('an unsaved edit remains available when another tab removes its browser file', async ({ page }) => {
    const app = await offlineEditor(page, { autoSave: false });
    await reopen(page, app.password, 'Travel');
    await editEntry(page, 'Travel', 'Keep this draft');
    await expect(page.locator('#sync-state')).toHaveClass(/sync--pending/);
    await openSyncPanel(page);
    const { panel, stop } = stopControls(page);
    await expect(stop).toBeEnabled();
    await expect(panel).not.toContainText('Queued uploads');
    await removeBrowserCopy(app);
    await expect(panel.getByRole('alert')).toContainText('The browser copy is missing.');
    await expect(stop).toHaveCount(0);
    await expect(panel).not.toContainText('Save changes in browser storage before syncing.');
    await page.getByRole('button', { name: 'Back to vault', exact: true }).click();
    await expect(page.locator('#sync-state')).toHaveClass(/sync--pending/);
    await expect(page.locator('#entry-title')).toHaveText('Keep this draft');
    await page.keyboard.press('ControlOrMeta+s');
    await expect(page.locator('.command-status')).toContainText('Could not save');
    await expect(page.locator('#entry-title')).toHaveText('Keep this draft');

    await activateVaultUtility(page, 'Settings');
    await page.getByRole('tab', { name: 'Database', exact: true }).click();
    const form = page.getByRole('form', { name: 'Database settings: Tasks', exact: true });
    const [download] = await Promise.all([
        page.waitForEvent('download'),
        form.getByRole('button', { name: 'Download KDBX', exact: true }).click()
    ]);
    const stream = await download.createReadStream();
    if (!stream) throw Error('Missing recovery download');
    const recovered = await kdbx.Kdbx.load(Uint8Array.from(await buffer(stream)).buffer,
        new kdbx.Credentials(kdbx.ProtectedValue.fromString(app.password)));
    expect(recovered.getDefaultGroup().entries[0].fields.get('Title')).toBe('Keep this draft');
    expect(await app.other.evaluate(async id => {
        const cache = await window.revisionTest.open('FilesCache');
        try { return (await cache.keys(IDBKeyRange.only(id))).length; }
        finally { cache.db.close(); }
    }, app.target.id)).toBe(0);
});
