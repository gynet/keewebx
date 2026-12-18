import { expect, test, type Page } from '@playwright/test';
import { checkSaved, editEntry, offlineEditor, openSyncPanel, reopen, stopControls } from './queue-editor';
import { loadStorage } from './revision-fixture';

test.use({ serviceWorkers: 'block' });

async function conflictEditor(page: Page) {
    const app = await offlineEditor(page);
    const { other, target, password } = app;
    const incoming = await other.evaluate(async id => {
        const cache = await window.revisionTest.open('FilesCache');
        try {
            const [bytes] = await cache.values(IDBKeyRange.only(id));
            if (!(bytes instanceof ArrayBuffer)) throw Error('missing original copy');
            return [...new Uint8Array(bytes)];
        } finally { cache.db.close(); }
    }, target.id);
    await reopen(page, password, 'Travel');
    await editEntry(page, 'Travel', 'Local edit');
    await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
    const saved = await checkSaved(app, 'Local edit', 1);
    const stage = () => other.evaluate(async ({ id, vaultId, incoming }) => {
        const { open, hash, allow } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const [local] = await cache.values(IDBKeyRange.only(id));
            if (!(local instanceof ArrayBuffer)) throw Error('missing saved copy');
            const bytes = Uint8Array.from(incoming).buffer;
            const { copies } = cache.stores(id, vaultId);
            await copies.stage({ bytes: local, head: await hash(local) }, { bytes, head: await hash(bytes) }, allow);
        } finally { cache.db.close(); }
    }, { ...target, incoming });
    const { panel } = stopControls(page);
    const summary = panel.locator('.device-sync__copies summary');
    return { app, stage, summary, panel, saved };
}

test('an open settings page follows conflict copies added and removed in another tab', async ({ page }) => {
    const { app, stage, summary, panel, saved } = await conflictEditor(page);
    await openSyncPanel(page);
    await expect(panel).toContainText('Queued uploads · 1');
    await expect(summary).toHaveCount(0);
    await stage();
    await expect(summary).toHaveText('Conflict copies (2)');
    await summary.click();
    await app.other.evaluate(async ({ id, vaultId }) => {
        const { open, allow } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const { copies } = cache.stores(id, vaultId);
            const incoming = (await copies.list()).find(copy => copy.source === 'incoming');
            if (!incoming) throw Error('missing conflict copy');
            await copies.remove(incoming, allow);
        } finally { cache.db.close(); }
    }, app.target);
    await expect(summary).toHaveText('Conflict copies (1)');
    await expect(panel.locator('.device-sync__copy')).toContainText('This device');
    await stage();
    await expect(summary).toHaveText('Conflict copies (2)');
    await expect(panel).toContainText('Queued uploads · 1');
    expect(await checkSaved(app, 'Local edit', 1)).toEqual(saved);
});

test('conflict downloads and deletion reopen the database after a version change', async ({ page }) => {
    const { app, stage, summary, panel, saved } = await conflictEditor(page);
    await stage();
    await openSyncPanel(page);
    await expect(summary).toHaveText('Conflict copies (2)');
    await summary.click();
    await app.other.evaluate(async () => {
        const { db } = await window.revisionTest.open('FilesCache');
        const { name, version } = db;
        db.close();
        await new Promise<void>((resolve, reject) => {
            const upgrade = indexedDB.open(name, version + 1);
            upgrade.onblocked = () => reject(Error('editor retained the old connection'));
            upgrade.onerror = () => reject(upgrade.error);
            upgrade.onsuccess = () => { upgrade.result.close(); resolve(); };
        });
    });
    const local = panel.locator('.device-sync__copy').filter({ hasText: 'This device' });
    const [file] = await Promise.all([
        page.waitForEvent('download'),
        local.getByRole('button', { name: 'Download KDBX', exact: true }).click()
    ]);
    const stream = await file.createReadStream();
    if (!stream) throw Error('missing conflict download');
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    expect([...Buffer.concat(chunks)]).toEqual(saved.primary);
    page.once('dialog', dialog => dialog.accept());
    await local.getByRole('button', { name: 'Delete copy' }).click();
    await expect(summary).toHaveText('Conflict copies (1)');
    await expect(local).toHaveCount(0);
    await stage();
    await expect(summary).toHaveText('Conflict copies (2)');
    await expect(panel.getByRole('alert')).toHaveCount(0);
    expect(await checkSaved(app, 'Local edit', 1)).toEqual(saved);
});

test('only committed changes to the conflict list notify its observers', async ({ page }) => {
    await loadStorage(page);
    const result = await page.evaluate(async () => {
        const { open, hash, allow, file, vaultStateKey, watchReport } = window.revisionTest;
        const cache = await open();
        let updates = 0, uploads = 0;
        const stopCopies = watchReport(cache.db, file, () => { updates++; }, 'conflicts');
        const stopQueue = watchReport(cache.db, file, () => { uploads++; }, 'enqueue');
        try {
            await cache.save();
            await cache.edit(store => store.put({ peers: [] }, vaultStateKey(file)));
            const { copies } = cache.stores();
            const pair = async (value: number) => {
                const bytes = Uint8Array.of(value).buffer;
                return { bytes, head: await hash(bytes) };
            };
            const local = await pair(1), incoming = await pair(2);
            await copies.stage(local, incoming, allow);
            await copies.stage(local, incoming, allow);
            const [first] = await copies.list();
            const afterReplay = updates;
            // Abort after both deletes are queued, before the transaction commits.
            const remove = IDBObjectStore.prototype.delete;
            let aborted = false;
            try {
                IDBObjectStore.prototype.delete = function (key) {
                    const request = remove.call(this, key);
                    request.addEventListener('success', () => this.transaction.abort());
                    return request;
                };
                await copies.remove(first, allow);
            } catch { aborted = true; }
            finally { IDBObjectStore.prototype.delete = remove; }
            const kept = await copies.list();
            const afterAbort = updates;
            await copies.remove(first, allow);
            const remaining = await copies.list();
            return { afterReplay, aborted, afterAbort, kept: kept.length, remaining: remaining.length, updates, uploads };
        } finally { stopQueue(); stopCopies(); cache.db.close(); }
    });
    expect(result).toEqual({ afterReplay: 1, aborted: true, afterAbort: 1, kept: 2, remaining: 1, updates: 2, uploads: 0 });
});
