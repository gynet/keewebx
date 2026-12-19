import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { interruptRecentWrites } from './recent-fixture';
import { revisionFixture } from './revision-fixture';
import { activateVaultUtility } from './vault-utilities';
import {
    addInvalidQueueRow, checkSaved, editEntry, historyRows, offlineEditor, openSettings, openSyncPanel,
    reopen, simulateOffline, stopControls
} from './queue-editor';
import { connectDelivery } from './queue-delivery';
import { verifyDownload } from './queue-forks';

// The fixture serves its own page on the app origin. Keep the app shell from intercepting it.
test.use({ serviceWorkers: 'block' });

test('a local vault reports persisted task changes without enabling sync', async ({ page, context }) => {
    const { db, vault } = await openSettings(page);
    // The app stays on its production page. A second tab owns the synthetic
    // queue fixture in the same browser storage, with no delivery endpoint.
    const other = await context.newPage();
    await revisionFixture('storage', new URL(page.url()).origin)(other);
    const { id, entry } = await other.evaluate(async root => {
        const { open, vaultScope, nonce, signer, allow } = window.revisionTest;
        const cache = await open('FilesCache');
        const ids = (await cache.keys()).filter((key): key is string => typeof key === 'string');
        if (ids.length !== 1) throw Error('expected one synthetic file');
        const id = ids[0];
        const vaultId = await vaultScope(root);
        const entry = { peer: (await signer()).publicKey, vaultId, grantId: nonce(), revisionId: nonce(), entryId: nonce() };
        await cache.authorizeStorage([entry], id);
        await cache.stores(id, vaultId).queue.insert(entry, allow);
        return { id, entry };
    }, db.getDefaultGroup().uuid.id);
    await page.bringToFront();
    await expect(vault).toContainText('Queued uploads · 1');
    await expect(vault).not.toContainText('Storage receipts for this version');
    await other.evaluate(async ({ id, entry }) => {
        const { open, allow } = window.revisionTest;
        const cache = await open('FilesCache');
        await cache.stores(id, entry.vaultId).queue.remove(entry, allow);
    }, { id, entry });
    await expect(vault).toContainText('Queued uploads · 0');
    await expect(vault).not.toContainText('Storage receipts for this version');
    await expect(vault).not.toContainText('confirmed this version');
    await expect(page.getByLabel('Enable device sync')).not.toBeChecked();
});

test('a metadata-only commit refreshes recovery availability in another open tab', async ({ page, context }) => {
    const { vault } = await openSettings(page);
    const download = vault.getByRole('button', { name: 'Download previous encrypted copy' });
    const other = await context.newPage();
    await revisionFixture('state', new URL(page.url()).origin)(other);
    await page.bringToFront();
    await expect(download).toHaveCount(0);
    const fileId = await other.evaluate(async () => {
        const { cacheDb } = window.revisionState;
        const db = await cacheDb();
        const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
            const request = db.transaction('files').objectStore('files').getAllKeys();
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        const ids = keys.filter((key): key is string => typeof key === 'string');
        if (ids.length !== 1) throw Error('expected one synthetic file');
        return ids[0];
    });
    await other.evaluate(async id => {
        const { update, bytes } = window.revisionState;
        await update(id, record => { record.previous = bytes(2); });
    }, fileId);
    await expect(download).toBeVisible();
    await other.evaluate(id => window.revisionState.update(id, record => { delete record.previous; }), fileId);
    await expect(download).toHaveCount(0);
    await expect(page.getByLabel('Enable device sync')).not.toBeChecked();
});

test('an offline tab cannot attribute a replacement file confirmation to its open version', async ({ page, context }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'onLine', { value: false }));
    const { db, enabled, password, vault } = await openSettings(page);
    await enabled.check();
    const writer = await context.newPage();
    await revisionFixture('storage', new URL(page.url()).origin)(writer);
    db.getDefaultGroup().entries[0].fields.set('Title', 'Saved in the other tab');
    // The fixture supplies only local display metadata. No device is connected.
    await writer.evaluate(async payload => {
        const { open, hash, vaultStateKey, notifyReportCommit } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const ids = (await cache.keys()).filter((key): key is string => typeof key === 'string');
            if (ids.length !== 1) throw Error('expected one synthetic file');
            const bytes = Uint8Array.from(payload).buffer;
            const head = await hash(bytes);
            await cache.edit(store => {
                store.put(bytes, ids[0]);
                store.put({ peers: [{ key: 'history', name: 'Offline copy', confirmed: Date.now(), head }] },
                    vaultStateKey(ids[0]));
                notifyReportCommit(store, ids[0]);
            });
        } finally { cache.db.close(); }
    }, [...new Uint8Array(await db.save())]);
    await page.bringToFront();
    await expect(vault).toContainText('1 selected · 1 synced before · 0 confirmed this version');
    await writer.close();
    await page.getByRole('button', { name: 'Back to vault', exact: true }).click();
    await expect(page.locator('.entry-row').filter({ hasText: 'Travel' })).toBeVisible();
    const status = page.locator('.vault-p2p');
    const match = 'Last confirmation matches this saved version';
    const different = 'Last confirmation was for a different version';
    await expect(status.getByTitle(/Last confirmed/)).toHaveCount(1);
    await expect(status).not.toContainText(match);
    await expect(status).not.toContainText(different);
    await reopen(page, password, 'Saved in the other tab');
    await expect(status).toContainText(match);
    await expect(status).not.toContainText('Current version confirmed');
    await expect(status).toContainText('Waiting for the other device');
    await editEntry(page, 'Saved in the other tab', 'My next edit');
    await expect(status).toContainText(different);
    await expect(status).not.toContainText(match);
    await expect(status).not.toContainText('Current version confirmed');
});

test('the local device name follows the vault owner across offline reloads', { tag: '@member-settings' }, async ({ page }) => {
    await simulateOffline(page);
    const { enabled, password, vault } = await openSettings(page);
    await enabled.check();
    await page.setViewportSize({ width: 320, height: 740 });
    const self = page.locator('.device-sync__self');
    const owner = vault.locator('.vault-owner');
    const name = 'Office'.repeat(8);
    await expect(owner).toHaveText(['Original owner · Desktop browser (This device)']);
    await self.getByRole('button', { name: 'Rename this device' }).click();
    const field = self.getByLabel('This device name', { exact: true });
    await expect(field).toHaveValue('');
    await field.fill(' ' + name + ' ');
    await self.getByRole('button', { name: 'Save name' }).click();
    await expect(self.locator('strong')).toHaveText(name);
    await expect(owner).toHaveText(['Original owner · ' + name + ' (This device)']);
    expect(await self.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await reopen(page, password, 'Travel');
    await openSyncPanel(page);
    await expect(self.locator('strong')).toHaveText(name);
    await expect(owner).toHaveText(['Original owner · ' + name + ' (This device)']);
    await self.getByRole('button', { name: 'Rename this device' }).click();
    await field.fill('');
    await self.getByRole('button', { name: 'Save name' }).click();
    await expect(owner).toHaveText(['Original owner · Desktop browser (This device)']);
});

test('local aliases preserve confirmations across offline reloads', { tag: '@member-settings' }, async ({ page, context }) => {
    await simulateOffline(page);
    const { enabled, password, vault } = await openSettings(page);
    await enabled.check();
    const other = await context.newPage();
    await revisionFixture('storage', new URL(page.url()).origin)(other);
    const { fallback, confirmed } = await other.evaluate(async () => {
        const { open, hash, nonce, signer, vaultStateKey } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const ids = (await cache.keys()).filter((key): key is string => typeof key === 'string');
            if (ids.length !== 1) throw Error('expected one synthetic file');
            const [bytes] = await cache.values(IDBKeyRange.only(ids[0]));
            if (!(bytes instanceof ArrayBuffer)) throw Error('expected a saved vault');
            const device = { key: (await signer()).publicKey, name: 'Phone', kind: 'mobile', secret: nonce() };
            const peer = { ...device, head: await hash(bytes), confirmed: Date.now() };
            await cache.edit(store => {
                store.add([device], ['device-sync-devices', 1]);
                store.put({ peers: [peer] }, vaultStateKey(ids[0]));
            });
            return { fallback: 'Device ' + device.key.slice(-6), confirmed: new Date(peer.confirmed).toISOString() };
        } finally { cache.db.close(); }
    });
    await other.close();

    const member = page.locator('.device-sync__peer');
    const status = page.locator('.vault-p2p');
    async function checkVault(name: string) {
        await expect(status.locator('strong')).toHaveText(name);
        await expect(status.locator('time')).toHaveAttribute('datetime', confirmed);
        await expect(status).toContainText('Last confirmation matches this saved version');
    }
    async function rename(from: string, value: string, expected: string) {
        await openSyncPanel(page);
        const edit = member.getByRole('button', { name: 'Rename ' + from, exact: true });
        await expect(edit).toBeVisible();
        await edit.click();
        const field = member.getByLabel('Device name', { exact: true });
        await expect(field).toHaveValue(from);
        await field.fill(value);
        await member.getByRole('button', { name: 'Save name', exact: true }).click();
        await expect(member.getByLabel('Device type for ' + expected, { exact: true })).toHaveValue('mobile');
        const links = vault.locator('details.vault-links');
        await expect(links).toHaveJSProperty('open', true);
        await expect(links.getByRole('checkbox', { name: 'Sync Tasks with ' + expected, exact: true })).toBeChecked();
        await expect(vault.locator('.vault-owner')).toHaveText(['Original owner · Desktop browser (This device)']);
        expect(await member.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        await page.getByRole('button', { name: 'Back to vault', exact: true }).click();
        await checkVault(expected);
        await reopen(page, password, 'Travel');
        await checkVault(expected);
    }
    await reopen(page, password, 'Travel');
    await checkVault('Phone');
    await page.setViewportSize({ width: 320, height: 740 });
    const name = 'Pocket'.repeat(8);
    await rename('Phone', ' ' + name + ' ', name);
    await rename(name, '   ', fallback);
});

test('a paused extension leaves offline edits in the primary file without staging history', async ({ page }) => {
    const { other, target, password, enabled } = await offlineEditor(page);
    await enabled.uncheck();
    await expect(enabled).not.toBeChecked();
    await reopen(page, password, 'Travel');
    await editEntry(page, 'Travel', 'Saved only here');
    await expect(page.locator('#sync-state')).toHaveText('Up to date');
    await reopen(page, password, 'Saved only here');
    const counts = await other.evaluate(async ({ id, vaultId, peer }) => {
        const { open } = window.revisionTest;
        const cache = await open('FilesCache');
        const { snapshots, queue } = cache.stores(id, vaultId);
        const revisions = await snapshots.list(vaultId);
        const rows = await queue.list(vaultId, peer);
        cache.db.close();
        return [revisions.length, rows.length];
    }, target);
    expect(counts).toEqual([0, 0]);
});

test('closing a workspace with auto-save off commits the last offline edit and its history together',
    async ({ page }) => {
        const app = await offlineEditor(page, { autoSave: false });
        await reopen(page, app.password, 'Travel');
        await editEntry(page, 'Travel', 'Final edit');
        await expect(page.locator('#sync-state')).toHaveClass(/sync--pending/);
        await activateVaultUtility(page, 'Lock');
        await expect(page.locator('#password')).toBeVisible();
        await reopen(page, app.password, 'Final edit');
        await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
        const saved = await checkSaved(app, 'Final edit', 1);
        expect(saved.tasks).toEqual([saved.id]);
    });

test('ordinary saves while offline persist the exact files and link the next edit after a restart',
    async ({ page }) => {
        const app = await offlineEditor(page);
        const { password } = app;
        async function edit(title: string, next: string, count: number) {
            await editEntry(page, title, next);
            await expect(page.locator('#sync-state')).toHaveText('Saved in browser');
            await expect(page.getByText('Queued uploads · ' + count, { exact: true }).first()).toBeVisible();
            return checkSaved(app, next, count);
        }

        await reopen(page, password, 'Travel');
        const first = await edit('Travel', 'Travel A', 1);
        expect(first.parents).toEqual([]);
        expect(first.tasks).toEqual([first.id]);
        await reopen(page, password, 'Travel A');
        const enabled = await openSyncPanel(page);
        await enabled.uncheck();
        await enabled.check();
        await page.getByRole('button', { name: 'Back to vault', exact: true }).click();
        const second = await edit('Travel A', 'Travel B', 2);
        expect(second.parents).toEqual([first.id]);
        expect(second.tasks).toEqual([first.id, second.id].sort());
        await reopen(page, password, 'Travel B');
        await expect(page.getByText('Queued uploads · 2', { exact: true }).first()).toBeVisible();
    });

test('after an interrupted copy, the older confirmation leaves the next offline edit queued', { tag: '@queue-smoke' }, async ({ page }) => {
    const app = await offlineEditor(page);
    await reopen(page, app.password, 'Travel');
    await editEntry(page, 'Travel', 'First edit');
    await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
    const first = await checkSaved(app, 'First edit', 1);
    const original = { heads: [first.id], missing: [], bytes: first.primary };
    const { replay, stats } = await connectDelivery(app);
    expect(await replay(first.id, true)).toEqual({
        ...original, confirmed: false, proof: false, queued: 1, writes: 1
    });
    expect(stats).toEqual({ lookups: 1, payloads: 1, writes: 1 });
    await reopen(page, app.password, 'First edit');
    await editEntry(page, 'First edit', 'Second edit');
    await expect(page.getByText('Queued uploads · 2', { exact: true }).first()).toBeVisible();
    const second = await checkSaved(app, 'Second edit', 2);
    expect(second.parents).toEqual([first.id]);
    await openSyncPanel(page);
    const vault = page.locator('.device-sync__vault').filter({ hasText: 'Tasks' });
    await expect(vault).toContainText('Queued uploads · 2');
    await expect(vault).toContainText('Storage receipts for this version · 0 of 1');
    expect(await replay(first.id)).toEqual({
        ...original, confirmed: true, proof: true, queued: 1, writes: 0
    });
    expect(stats).toEqual({ lookups: 2, payloads: 1, writes: 1 });
    await expect(vault).toContainText('Queued uploads · 1');
    await expect(vault).toContainText('Storage receipts for this version · 0 of 1');
    expect((await checkSaved(app, 'Second edit', 2)).tasks).toEqual([second.id]);
    expect(await replay(second.id)).toEqual({
        confirmed: true, proof: true, queued: 0, writes: 1, heads: [second.id], missing: [], bytes: second.primary
    });
    expect(stats).toEqual({ lookups: 3, payloads: 2, writes: 2 });
    await expect(vault).toContainText('Queued uploads · 0');
    await expect(vault).toContainText('Storage receipts for this version · 1 of 1');
    await expect(vault).not.toContainText('confirmed this version');
    await reopen(page, app.password, 'Second edit');
    expect((await checkSaved(app, 'Second edit', 2)).tasks).toEqual([]);
    await openSyncPanel(page);
    await expect(vault).toContainText('Storage receipts for this version · 1 of 1');
});

test('a restored copy cannot lend its storage receipts to a different open file', async ({ page }) => {
    const app = await offlineEditor(page);
    await reopen(page, app.password, 'Travel');
    await editEntry(page, 'Travel', 'First save');
    await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
    const first = await checkSaved(app, 'First save', 1);
    const { replay } = await connectDelivery(app);
    expect((await replay(first.id)).confirmed).toBe(true);
    await expect(page.getByText('Queued uploads · 1', { exact: true })).toHaveCount(0);
    await editEntry(page, 'First save', 'Second save');
    await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
    await openSyncPanel(page);
    const panel = page.locator('.device-sync__vault').filter({ hasText: 'Tasks' });
    await expect(panel).toContainText('Storage receipts for this version · 0 of 1');
    // A separate local store writer restores the previous version while the
    // editor still has the second version open. Cancel the outstanding row
    // to notify the settings view only after the restoration commits.
    await app.other.evaluate(async ({ target: { id, vaultId, peer }, revisionId }) => {
        const { open, fileRecords, allow } = window.revisionTest;
        const source = await open('FilesCache');
        const { snapshots, queue } = source.stores(id, vaultId);
        const previous = await snapshots.read(vaultId, revisionId);
        const [row] = await queue.list(vaultId, peer);
        if (!previous || !row) throw Error('expected previous and queued versions');
        await source.edit(store => {
            store.put(previous.bytes, id);
            store.put(revisionId, fileRecords(id, 'revisions', vaultId).key('local-head'));
        });
        if (!await queue.remove(row, allow)) throw Error('missing queued version');
        source.db.close();
    }, { target: app.target, revisionId: first.id });
    await expect(panel).toContainText('Queued uploads · 0');
    await expect(panel).not.toContainText('Storage receipts for this version');
    await reopen(page, app.password, 'First save');
    await openSyncPanel(page);
    await expect(panel).toContainText('Storage receipts for this version · 1 of 1');
});

test('stopping a vault with an unsaved edit leaves it pending for a final local save', async ({ page }) => {
    const app = await offlineEditor(page, { autoSave: false });
    await reopen(page, app.password, 'Travel');
    await editEntry(page, 'Travel', 'Still here');
    await expect(page.locator('#sync-state')).toHaveClass(/sync--pending/);
    await openSyncPanel(page);
    const { panel, stop, stopSync } = stopControls(page);
    await expect(stop).toBeEnabled();
    await expect(panel).not.toContainText('Storage receipts');
    await expect(panel).not.toContainText('Queued uploads');
    await stopSync(true);
    await expect(stop).toHaveCount(0);
    await page.getByRole('button', { name: 'Back to vault', exact: true }).click();
    await expect(page.locator('#sync-state')).toHaveClass(/sync--pending/);
    await activateVaultUtility(page, 'Lock');
    await expect(page.locator('#password')).toBeVisible();
    await reopen(page, app.password, 'Still here');
    expect(await historyRows(app)).toEqual({ queued: 0, receipts: 0, snapshots: 0 });
    await openSyncPanel(page);
    await expect(panel).toContainText('Browser storage · Mesh off');
});

test('stopping one vault cancels its queue while keeping its local file and versions across restart', { tag: '@queue-smoke' }, async ({ page }) => {
    const app = await offlineEditor(page);
    const { panel, stop, stopSync } = stopControls(page);
    const back = page.getByRole('button', { name: 'Back to vault', exact: true });

    await reopen(page, app.password, 'Travel');
    await editEntry(page, 'Travel', 'Copied once');
    await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
    const first = await checkSaved(app, 'Copied once', 1);
    const { replay } = await connectDelivery(app);
    expect((await replay(first.id)).confirmed).toBe(true);
    await openSyncPanel(page);
    await expect(panel).toContainText('Queued uploads · 0');
    await expect(stop).toBeEnabled();
    await back.click();
    await editEntry(page, 'Copied once', 'Keep locally');
    await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
    const second = await checkSaved(app, 'Keep locally', 2);
    await openSyncPanel(page);
    await expect(panel).toContainText('Queued uploads · 1');
    const before = { queued: 1, receipts: 1, snapshots: 2 };
    expect(await historyRows(app)).toEqual(before);
    await stopSync(false);
    expect(await historyRows(app)).toEqual(before);
    await expect(panel).toContainText('Queued uploads · 1');
    await stopSync(true);
    await expect(panel).toContainText('Browser storage · Mesh off');
    await expect(stop).toHaveCount(0);
    await expect(panel).not.toContainText('Queued uploads');
    await expect(panel).not.toContainText('Storage receipts');
    await expect(page.getByLabel('Enable device sync')).toBeChecked();
    const retained = { queued: 0, receipts: 0, snapshots: 2 };
    expect(await historyRows(app)).toEqual(retained);
    await reopen(page, app.password, 'Keep locally');
    expect(await checkSaved(app, 'Keep locally', 2)).toEqual({ ...second, tasks: [] });
    await editEntry(page, 'Keep locally', 'Local only');
    await expect(page.locator('#sync-state')).toHaveText('Saved in browser');
    await reopen(page, app.password, 'Local only');
    expect(await historyRows(app)).toEqual(retained);
    await openSyncPanel(page);
    await expect(panel).toContainText('Browser storage · Mesh off');
    await expect(stop).toHaveCount(0);
});

test('a queue error after restart preserves the stop action and never reports an empty queue', async ({ page }) => {
    const app = await offlineEditor(page);
    await reopen(page, app.password, 'Travel');
    await editEntry(page, 'Travel', 'Recoverable');
    await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
    const before = await checkSaved(app, 'Recoverable', 1);
    await addInvalidQueueRow(app);
    await reopen(page, app.password, 'Recoverable');
    await openSyncPanel(page);
    const { panel, stopSync } = stopControls(page);
    await expect(panel.getByRole('alert')).toContainText('Could not update sync data');
    await expect(panel).not.toContainText('Queued uploads');
    await expect(panel).not.toContainText('Storage receipts');
    await expect(panel).not.toContainText('Mesh off');
    await stopSync(false);
    expect(await historyRows(app)).toEqual({ queued: 2, receipts: 0, snapshots: 1 });
    await stopSync(true);
    await expect(panel).toContainText('Browser storage · Mesh off');
    await expect(panel.getByRole('alert')).toHaveCount(0);
    await reopen(page, app.password, 'Recoverable');
    expect(await historyRows(app)).toEqual({ queued: 0, receipts: 0, snapshots: 1 });
    expect(await checkSaved(app, 'Recoverable', 1)).toEqual({ ...before, tasks: [] });
});

test('local history follows out-of-order snapshots in another tab and survives stopping and reopening',
    async ({ page }) => {
        const app = await offlineEditor(page);
        await reopen(page, app.password, 'Travel');
        await openSyncPanel(page);
        const { panel, stopSync } = stopControls(page);
        const summary = panel.locator('summary').filter({ hasText: 'Local version history' });
        await expect(panel).toContainText('Queued uploads · 0');
        await expect(summary).toBeHidden();
        const primary = () => app.other.evaluate(async id => {
            const cache = await window.revisionTest.open('FilesCache');
            try {
                const [bytes] = await cache.values(IDBKeyRange.only(id));
                if (!(bytes instanceof ArrayBuffer)) throw Error('missing browser copy');
                return Array.from(new Uint8Array(bytes));
            } finally { cache.db.close(); }
        }, app.target.id);
        const original = await primary();

        // Keep the missing parent in the writer tab until the settings view
        // has reported the incomplete child. Only snapshot records change.
        const writer = await app.other.evaluateHandle(async ({ id, vaultId }) => {
            const { open, signer, signRevision, allow } = window.revisionTest;
            const author = await signer();
            async function version(value: number, parents: string[] = []) {
                const bytes = Uint8Array.of(value).buffer;
                const revision = await signRevision(author, { vaultId, parents, timestamp: value }, bytes);
                return { revision, bytes };
            }
            const parent = await version(1);
            const child = await version(2, [parent.revision.revisionId]);
            const branch = await version(3);
            // The incomplete merge must not hide its complete parent. Both
            // pending tips share the same child and missing ancestor.
            const merged = await version(4, [child.revision.revisionId, branch.revision.revisionId]);
            const sibling = await version(5, [child.revision.revisionId]);
            async function append(snapshot: typeof parent) {
                const cache = await open('FilesCache');
                try { await cache.stores(id, vaultId).snapshots.putIfAbsent(snapshot, allow); }
                finally { cache.db.close(); }
            }
            await append(child);
            return {
                async extend() {
                    await append(merged);
                    await append(branch);
                    await append(sibling);
                    return {
                        merged: merged.revision.revisionId, sibling: sibling.revision.revisionId,
                        complete: branch.revision.revisionId
                    };
                },
                complete: () => append(parent)
            };
        }, app.target);
        await expect(summary).toBeVisible();
        await summary.click();
        await expect(panel).toContainText('Saved versions · 1');
        await expect(panel).toContainText('Complete branches · 0');
        await expect(panel).toContainText('Versions waiting for ancestors · 1');
        const waiting = panel.getByRole('button', { name: /history incomplete/ });
        const branches = panel.getByRole('button', { name: /Download branch/ });
        await expect(waiting).toHaveCount(1);
        await expect(branches).toHaveCount(0);
        const ids = await writer.evaluate(writer => writer.extend());
        await expect(panel).toContainText('Versions waiting for ancestors · 3');
        await expect(panel).toContainText('Complete branches · 1');
        await expect(waiting).toHaveCount(2);
        await expect(branches).toHaveCount(1);
        await expect(panel.getByRole('button', { name: /Use newer version|Review branch|Use branch/ })).toHaveCount(0);
        await page.setViewportSize({ width: 320, height: 740 });
        for (const button of [waiting.first(), waiting.last(), branches]) {
            await expect.poll(() => button.evaluate(element => {
                const box = element.getBoundingClientRect();
                return box.left >= 0 && box.right <= innerWidth && element.scrollWidth <= element.clientWidth;
            })).toBe(true);
        }
        await verifyDownload(page, { id: ids.merged, history: [4] }, 'pending');
        await verifyDownload(page, { id: ids.sibling, history: [5] }, 'pending');
        await verifyDownload(page, { id: ids.complete, history: [3] });
        expect(await primary()).toEqual(original);
        // A version change closes the editor's original IndexedDB connection.
        // Leave history expanded and require the next commit to refresh it.
        await app.other.evaluate(async () => {
            const cache = await window.revisionTest.open('FilesCache');
            const { name, version } = cache.db;
            cache.db.close();
            await new Promise<void>((resolve, reject) => {
                const request = indexedDB.open(name, version + 1);
                request.onsuccess = () => { request.result.close(); resolve(); };
                request.onerror = () => reject(request.error);
                request.onblocked = () => reject(Error('editor retained the old connection'));
            });
        });
        await writer.evaluate(writer => writer.complete());
        await writer.dispose();
        await expect(panel).toContainText('Saved versions · 5');
        await expect(panel).toContainText('Complete branches · 2');
        await expect(panel).toContainText('Versions waiting for ancestors · 0');
        await expect(waiting).toHaveCount(0);
        await expect(branches).toHaveCount(2);
        await verifyDownload(page, { id: ids.merged, history: [4] });
        await verifyDownload(page, { id: ids.sibling, history: [5] });
        await expect(panel).toContainText('Queued uploads · 0');
        expect(await primary()).toEqual(original);

        await stopSync(true);
        await expect(panel).toContainText('Browser storage · Mesh off');
        await expect(summary).toBeVisible();
        await reopen(page, app.password, 'Travel');
        await openSyncPanel(page);
        await summary.click();
        await expect(panel).toContainText('Complete branches · 2');
        await expect(panel).toContainText('Versions waiting for ancestors · 0');
        expect(await primary()).toEqual(original);
    });

test('a missing history payload leaves the upload count and stop action available', async ({ page }) => {
    const app = await offlineEditor(page);
    await reopen(page, app.password, 'Travel');
    await editEntry(page, 'Travel', 'Keep this edit');
    await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
    await app.other.evaluate(async ({ id, vaultId, peer }) => {
        const { open, fileRecords } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const { queue, snapshots } = cache.stores(id, vaultId);
            const [row] = await queue.list(vaultId, peer);
            if (!row) throw Error('missing queued edit');
            const saved = await snapshots.read(vaultId, row.revisionId);
            if (!saved) throw Error('expected a saved edit');
            const records = fileRecords(id, 'revisions', vaultId);
            await cache.edit(store => store.delete(records.key('payload', saved.revision.contentHash)));
        } finally { cache.db.close(); }
    }, app.target);
    await openSyncPanel(page);
    const { panel, stopSync } = stopControls(page);
    await panel.locator('summary').filter({ hasText: 'Local version history' }).click();
    await expect(panel).toContainText('Local version history is unavailable. Check browser storage and try again.');
    await expect(panel).not.toContainText('Complete branches');
    await expect(panel).not.toContainText('Versions waiting for ancestors');
    await expect(panel).toContainText('Queued uploads · 1');
    await stopSync(true);
    await expect(panel).toContainText('Browser storage · Mesh off');
    expect(await historyRows(app)).toEqual({ queued: 0, receipts: 0, snapshots: 1 });
    await reopen(page, app.password, 'Keep this edit');
});

test('retrying a failed recent vault list update after removal never deletes the browser copy twice',
    async ({ page }) => {
        const app = await offlineEditor(page);
        await reopen(page, app.password, 'Travel');
        await editEntry(page, 'Travel', 'Last local edit');
        await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
        await activateVaultUtility(page, 'Lock');
        await expect(page.locator('#password')).toBeVisible();

        const recent = () => page.evaluate(() => JSON.parse(localStorage.fileInfo));
        const original = await recent();
        expect(original).toEqual([expect.objectContaining({ id: app.target.id })]);
        const records = () => app.other.evaluate(async id => {
            const { open, fileRecords } = window.revisionTest;
            const cache = await open('FilesCache');
            try {
                return {
                    primary: (await cache.keys(IDBKeyRange.only(id))).length,
                    related: (await cache.keys(fileRecords(id).range())).length
                };
            } finally { cache.db.close(); }
        }, app.target.id);
        const before = await records();
        expect(before.primary).toBe(1);
        expect(before.related).toBeGreaterThan(0);
        expect(await historyRows(app)).toEqual({ queued: 1, receipts: 0, snapshots: 1 });

        const attempts = await interruptRecentWrites(page, [app.target.id], 1);
        const remove = page.getByRole('button', { name: 'Remove Tasks.kdbx from this browser', exact: true });
        await page.locator('.vault-row-wrap').hover();
        page.once('dialog', dialog => dialog.accept());
        await remove.click();
        const alert = page.getByRole('alert').filter({ hasText: 'The browser copy of Tasks.kdbx was removed' });
        await expect(alert.locator('.error')).toHaveText(
            'The browser copy of Tasks.kdbx was removed, but the recent vault list could not be saved.');
        await expect(page.locator('.vault-row')).toContainText('Tasks.kdbx');
        expect(await recent()).toEqual(original);
        expect(await records()).toEqual({ primary: 0, related: 0 });
        expect(await attempts.jsonValue()).toEqual({ primary: [app.target.id], list: 1 });

        await page.getByRole('button', { name: 'Deselect', exact: true }).click();
        await expect(remove).toBeDisabled();
        await page.locator('.vault-row').click();
        await expect(remove).toBeDisabled();
        await alert.getByRole('button', { name: 'Retry updating vault list', exact: true }).click();
        await expect(alert).toHaveCount(0);
        await expect(page.locator('.vault-row')).toHaveCount(0);
        expect(await attempts.jsonValue()).toEqual({ primary: [app.target.id], list: 2 });
        expect(await recent()).toEqual([]);
        await page.reload();
        await expect(page.locator('#open-file')).toBeVisible();
        await expect(page.locator('.vault-row')).toHaveCount(0);
        expect(await recent()).toEqual([]);
        expect(await records()).toEqual({ primary: 0, related: 0 });
    });

test('two interrupted removals keep separate retries and preserve the other selection', async ({ page }) => {
    await openSettings(page);
    await page.reload();
    await expect(page.locator('[data-vault="Tasks"]')).toBeVisible();
    await page.setInputFiles('#open-file-input', resolve(__dirname, '../../core/db/resources/KDBX4.1.kdbx'));
    await page.fill('#password', 'test');
    await page.click('#unlock');
    await expect(page.locator('.entry-row').first()).toBeVisible();
    await activateVaultUtility(page, 'Lock');
    await expect(page.locator('.vault-row')).toHaveCount(2);

    const recent = () => page.evaluate((): { id: string; name: string }[] => JSON.parse(localStorage.fileInfo));
    const original = await recent();
    const ids = original.map(file => file.id);
    expect(new Set(ids).size).toBe(2);
    const attempts = await interruptRecentWrites(page, ids, 2);
    const row = (name: string) => page.locator(`.vault-row[data-vault="${name}"]`);
    const alert = (name: string) => page.getByRole('alert').filter({ hasText: `The browser copy of ${name}.kdbx was removed` });
    const retry = (name: string) => alert(name).getByRole('button', { name: 'Retry updating vault list', exact: true });
    for (const { name } of original) {
        await page.locator('.vault-row-wrap').filter({ has: row(name) }).hover();
        page.once('dialog', dialog => dialog.accept());
        await page.getByRole('button', { name: `Remove ${name}.kdbx from this browser`, exact: true }).click();
        await expect(retry(name)).toBeVisible();
        await expect(retry(name)).toHaveAccessibleDescription(
            `The browser copy of ${name}.kdbx was removed, but the recent vault list could not be saved.`);
    }
    expect(await recent()).toEqual(original);
    expect(await attempts.jsonValue()).toEqual({ primary: ids, list: 2 });

    const [first, second] = original;
    await row(first.name).click();
    await page.setViewportSize({ width: 320, height: 740 });
    await retry(second.name).scrollIntoViewIfNeeded();
    await expect(retry(second.name)).toBeInViewport({ ratio: 1 });
    await retry(second.name).press('Enter');
    await expect(alert(second.name)).toHaveCount(0);
    await expect(row(first.name)).toHaveAttribute('aria-current', 'true');
    expect(await recent()).toEqual([first]);
    await retry(first.name).click();
    await expect(page.locator('.vault-row')).toHaveCount(0);
    expect(await attempts.jsonValue()).toEqual({ primary: ids, list: 4 });
    await page.reload();
    await expect(page.locator('#open-file')).toBeVisible();
    await expect(page.locator('.vault-row')).toHaveCount(0);
    expect(await recent()).toEqual([]);
});

test('retrying a recent removal preserves additions and removals made in another tab', async ({ page }) => {
    const { other, target } = await offlineEditor(page);
    await other.evaluate(() => {
        const files = JSON.parse(localStorage.fileInfo);
        localStorage.fileInfo = JSON.stringify([...files, { id: 'prior', name: 'Prior' }]);
    });
    await page.reload();
    await expect(page.locator('.vault-row')).toHaveCount(2);
    const attempts = await interruptRecentWrites(page, [target.id], 1);
    const remove = page.getByRole('button', { name: 'Remove Tasks.kdbx from this browser', exact: true });
    await page.locator('.vault-row-wrap').filter({ has: remove }).hover();
    page.once('dialog', dialog => dialog.accept());
    await remove.click();
    const retry = page.getByRole('button', { name: 'Retry updating vault list', exact: true });
    await expect(retry).toBeVisible();
    await page.locator('.vault-row[data-vault="Prior"]').click();
    await expect(page.locator('.card__title')).toHaveText('Prior.kdbx');

    // Only the synthetic list changes in the second tab. Preserve even fields
    // the current build does not know when removing the originally selected row.
    const added = { id: 'added', name: 'Added', extra: { retained: true } };
    await other.evaluate(added => {
        const [first] = JSON.parse(localStorage.fileInfo);
        localStorage.fileInfo = JSON.stringify([added, first]);
    }, added);
    await retry.click();
    await expect(retry).toHaveCount(0);
    expect(await other.evaluate(() => JSON.parse(localStorage.fileInfo))).toEqual([added]);
    expect(await attempts.jsonValue()).toEqual({ primary: [target.id], list: 2 });
    await expect(page.locator('.vault-row__name')).toHaveText(['Added.kdbx']);
    await expect(page.locator('.start__welcome')).toBeVisible();
    await page.reload();
    await expect(page.locator('.vault-row__name')).toHaveText(['Added.kdbx']);
});

test('an aborted removal and a later cache eviction never create a pending list retry', async ({ page }) => {
    const app = await offlineEditor(page);
    const { id } = app.target;
    await page.reload();
    await expect(page.locator('.vault-row')).toHaveCount(1);
    const remove = page.getByRole('button', { name: 'Remove Tasks.kdbx from this browser', exact: true });
    await page.evaluate(id => {
        const original = IDBObjectStore.prototype.delete;
        IDBObjectStore.prototype.delete = function (key) {
            const request = original.call(this, key);
            if (key === id && this.transaction.db.name.endsWith('FilesCache')) {
                request.addEventListener('success', () => this.transaction.abort());
            }
            return request;
        };
    }, id);
    await page.locator('.vault-row-wrap').hover();
    page.once('dialog', dialog => dialog.accept());
    await remove.click();
    await expect(page.getByRole('alert')).toContainText('The local copy could not be removed');
    const state = await app.other.evaluate(async id => {
        const cache = await window.revisionTest.open('FilesCache');
        try {
            return {
                primary: await cache.keys(IDBKeyRange.only(id)),
                receipt: await cache.keys(IDBKeyRange.only(['removed-copy', id]))
            };
        } finally { cache.db.close(); }
    }, id);
    expect(state).toEqual({ primary: [id], receipt: [] });
    await reopen(page, app.password, 'Travel');
    await activateVaultUtility(page, 'Lock');
    await app.other.evaluate(async id => {
        const cache = await window.revisionTest.open('FilesCache');
        try { await cache.evict(id); } finally { cache.db.close(); }
    }, id);
    await page.reload();
    await expect(remove).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Retry updating vault list', exact: true })).toHaveCount(0);
});

for (const change of ['replacement', 'completed removal'] as const) {
    test(`a restored list retry respects a ${change} from another page`, { tag: '@queue-smoke' }, async ({ page }) => {
        const app = await offlineEditor(page);
        const { id } = app.target;
        const copy = await app.other.evaluateHandle(async id => {
            const cache = await window.revisionTest.open('FilesCache');
            const [bytes] = await cache.values(IDBKeyRange.only(id));
            if (!(bytes instanceof ArrayBuffer)) throw Error('Expected a browser copy');
            const marker = ['removed-copy', id];
            return {
                marker: () => cache.keys(IDBKeyRange.only(marker)),
                replace: () => cache.edit(store => store.put(bytes, id)),
                async finish() {
                    localStorage.fileInfo = '[]';
                    await cache.edit(store => store.delete(marker));
                }
            };
        }, id);
        await page.reload();
        await expect(page.locator('.vault-row')).toHaveCount(1);
        await interruptRecentWrites(page, [id], 1);
        await page.locator('.vault-row-wrap').hover();
        page.once('dialog', dialog => dialog.accept());
        await page.getByRole('button', { name: 'Remove Tasks.kdbx from this browser', exact: true }).click();
        const retry = page.getByRole('button', { name: 'Retry updating vault list', exact: true });
        await expect(retry).toBeVisible();
        expect(await copy.evaluate(data => data.marker())).toHaveLength(1);
        await page.reload();
        await expect(retry).toBeVisible();
        const attempts = await interruptRecentWrites(page, [id], 0);
        if (change === 'replacement') await copy.evaluate(data => data.replace());
        else await copy.evaluate(data => data.finish());
        await retry.click();
        await expect(retry).toHaveCount(0);
        expect(await attempts.jsonValue()).toEqual({ primary: [], list: 0 });
        if (change === 'replacement') {
            await expect(page.getByRole('alert')).toContainText('The vault changed during removal');
            await expect(page.locator('.vault-row')).toHaveCount(1);
            await reopen(page, app.password, 'Travel');
            await editEntry(page, 'Travel', 'Recovered copy');
            await expect(page.locator('#sync-state')).toHaveText('Saved in browser');
            expect(await copy.evaluate(data => data.marker())).toHaveLength(0);
            await reopen(page, app.password, 'Recovered copy');
        } else {
            await expect(page.locator('.vault-row')).toHaveCount(0);
            await expect(page.locator('.start__welcome')).toBeVisible();
            await expect(page.getByRole('alert')).toHaveCount(0);
        }
    });
}

test('a local save without a history observer invalidates receipts in another tab only after commit',
    async ({ page, context }) => {
        const app = await offlineEditor(page);
        await reopen(page, app.password, 'Travel');
        await editEntry(page, 'Travel', 'Still queued');
        await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
        const prior = await checkSaved(app, 'Still queued', 1);
        await editEntry(page, 'Still queued', 'Confirmed');
        await expect(page.getByText('Queued uploads · 2', { exact: true }).first()).toBeVisible();
        const latest = await checkSaved(app, 'Confirmed', 2);
        const { replay } = await connectDelivery(app);
        expect((await replay(latest.id)).confirmed).toBe(true);
        const rows = { queued: 1, receipts: 1, snapshots: 2 };
        expect(await historyRows(app)).toEqual(rows);

        // Keep the report visible throughout both writes. Switching tabs or
        // changing a queue row could trigger an unrelated refresh.
        const writer = await context.newPage();
        await revisionFixture('state', new URL(page.url()).origin)(writer);
        await page.bringToFront();
        await openSyncPanel(page);
        const { panel } = stopControls(page);
        const confirmed = 'Storage receipts for this version · 1 of 1';
        await expect(panel).toContainText(confirmed);
        await expect(panel).toContainText('Queued uploads · 1');
        const local = await writer.evaluateHandle(async target =>
            window.revisionState.editor({ target, unobserved: true }), app.target);
        try {
            const rollback = await local.evaluate(async (editor, { id, bytes }) => {
                const { cacheDb, watchReport } = window.revisionState;
                let notices = 0;
                const stop = watchReport(await cacheDb(), id, () => notices++);
                const put = IDBObjectStore.prototype.put;
                IDBObjectStore.prototype.put = function (value, key) {
                    const request = put.call(this, value, key);
                    if (key === id) request.addEventListener('success', () => this.transaction.abort());
                    return request;
                };
                try {
                    const outcome = await editor.commit(Uint8Array.from(bytes).buffer)
                        .then(() => 'committed', error => error.name);
                    return { outcome, notices };
                } finally {
                    IDBObjectStore.prototype.put = put;
                    stop();
                }
            }, { id: app.target.id, bytes: prior.primary });
            expect(rollback).toEqual({ outcome: 'AbortError', notices: 0 });
            expect(await checkSaved(app, 'Confirmed', 2)).toEqual({ ...latest, tasks: [prior.id] });
            await expect(panel).toContainText(confirmed);

            await local.evaluate((editor, bytes) => editor.commit(Uint8Array.from(bytes).buffer), prior.primary);
            await expect(panel).not.toContainText('Storage receipts for this version');
            await expect(panel).toContainText('Queued uploads · 1');
            expect(await historyRows(app)).toEqual(rows);
        } finally {
            await local.evaluate(editor => editor.dispose());
            await writer.close();
        }
        await reopen(page, app.password, 'Still queued');
        await openSyncPanel(page);
        await expect(panel).toContainText('Queued uploads · 1');
        await expect(panel).not.toContainText('Storage receipts for this version');
    });

test('another tab stopping the queue clears confirmations and tasks but preserves expanded history',
    async ({ page, context }) => {
        const app = await offlineEditor(page);
        await reopen(page, app.password, 'Travel');
        await editEntry(page, 'Travel', 'First saved edit');
        await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
        await editEntry(page, 'First saved edit', 'Latest saved edit');
        await expect(page.getByText('Queued uploads · 2', { exact: true }).first()).toBeVisible();
        const saved = await checkSaved(app, 'Latest saved edit', 2);
        const { replay } = await connectDelivery(app);
        expect((await replay(saved.id)).confirmed).toBe(true);

        const writer = await context.newPage();
        await revisionFixture('state', new URL(page.url()).origin)(writer);
        await openSyncPanel(page);
        const { panel, stop } = stopControls(page);
        await panel.locator('summary').filter({ hasText: 'Local version history' }).click();
        await expect(panel).toContainText('Saved versions · 2');
        await expect(panel).toContainText('Queued uploads · 1');
        await expect(panel).toContainText('Storage receipts for this version · 1 of 1');
        await writer.evaluate(({ id, vaultId }) => window.revisionState.stopQueue(id, vaultId), app.target);
        await expect(panel).toContainText('Browser storage · Mesh off');
        await expect(panel).not.toContainText('Storage receipts');
        await expect(panel).not.toContainText('Queued uploads');
        await expect(stop).toHaveCount(0);
        await expect(panel).toContainText('Saved versions · 2');
        expect(await historyRows(app)).toEqual({ queued: 0, receipts: 0, snapshots: 2 });
        await writer.close();
        await reopen(page, app.password, 'Latest saved edit');
        expect(await checkSaved(app, 'Latest saved edit', 2)).toEqual({ ...saved, tasks: [] });
    });
