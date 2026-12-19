import { expect, test } from '@playwright/test';
import type { networkAdmission } from '../../extensions/keewebx-mesh/tests/revision-admission-fixture';
import { checkSaved, editEntry, goOnline, offlineEditor, openSettings, openSyncPanel, reopen, simulateOffline } from './queue-editor';
import { revisionFixture } from './revision-fixture';

declare global {
    interface Window { networkAdmission: typeof networkAdmission }
}

test.use({ serviceWorkers: 'block' });

test('opening the catalog and rejecting a bad invitation leaves the device unchanged', async ({ page, context }) => {
    await simulateOffline(page);
    const { enabled } = await openSettings(page);
    await enabled.check();
    const other = await context.newPage();
    await revisionFixture('storage', new URL(page.url()).origin)(other);
    const savedKeys = () => other.evaluate(async () => {
        const cache = await window.revisionTest.open('FilesCache');
        try { return await cache.keys(); } finally { cache.db.close(); }
    });
    const before = await savedKeys();
    await page.bringToFront();
    const catalog = page.locator('.device-sync__catalog');
    const toggle = catalog.getByText('Shared history catalog', { exact: true });
    const create = catalog.getByRole('button', { name: 'Create catalog and invite' });
    const join = catalog.getByRole('button', { name: 'Join with catalog invitation' });
    await toggle.click();
    await expect(create).toBeDisabled();
    await expect(join).toBeDisabled();
    await goOnline(page);
    await expect(create).toBeEnabled();
    // A mobile file picker can return its selection before the tab becomes visible.
    const setHidden = (hidden: boolean) => page.evaluate(hidden => {
        if (hidden) Object.defineProperty(document, 'hidden', { value: true, configurable: true });
        else Reflect.deleteProperty(document, 'hidden');
        document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
    const [picker] = await Promise.all([page.waitForEvent('filechooser'), join.click()]);
    await setHidden(true);
    await picker.setFiles({
        name: 'invalid.kwx-pair', mimeType: 'application/octet-stream', buffer: Buffer.from('invalid')
    });
    await expect(catalog.getByRole('alert')).toHaveCount(0);
    await setHidden(false);
    await expect(catalog.getByRole('alert')).toHaveText('Choose a current invitation from Shared history catalog.');
    await toggle.click();
    await expect(join).toBeHidden();
    await toggle.click();
    await expect(join).toBeEnabled();
    await expect(catalog.getByRole('alert')).toHaveCount(0);
    await expect(page.locator('.device-sync__peer')).toHaveCount(0);
    expect(await savedKeys()).toEqual(before);
});

test('the owner explicitly shares the current branch and can add a later save after restart', async ({ page, context }) => {
    const app = await offlineEditor(page);
    const catalog = await context.newPage();
    await revisionFixture('admission', new URL(page.url()).origin)(catalog);
    const prepared = () => catalog.evaluate(async () => {
        const { open, initialCopy, stagedHistory } = window.revisionTest;
        const cache = await open('FilesCache');
        const { network } = await window.networkAdmission.offlineRegistry(cache);
        try {
            const [share] = network.shares;
            if (!share) return [];
            const first = await initialCopy(cache.db, network, share).read();
            const versions = await stagedHistory(cache.db, network, share).list();
            return [first?.revision.revisionId, ...versions.map(row => row.revisionId)];
        } finally { network.close(); cache.db.close(); }
    });
    const show = async () => {
        await openSyncPanel(page);
        await page.getByText('Local version history', { exact: true }).click();
    };
    const share = page.getByRole('button', { name: 'Share branch history', exact: true });
    const badge = page.locator('.vault-share');
    const settings = page.locator('.device-sync__vault').getByText('History shared', { exact: true });
    await page.bringToFront();
    await reopen(page, app.password, 'Travel');
    await editEntry(page, 'Travel', 'First edit');
    await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
    const first = await checkSaved(app, 'First edit', 1);
    await show();
    await expect(page.getByText('Saved versions · 1', { exact: true })).toBeVisible();
    await expect(share).toHaveCount(0);
    // Only this fixture step enrolls the editor in a catalog.
    expect(await prepared()).toEqual([]);
    await reopen(page, app.password, 'First edit');
    await show();
    await expect(share).toBeEnabled();
    expect(await prepared()).toEqual([]);
    await expect(settings).toHaveCount(0);
    await share.click();
    await expect(page.getByText('Versions available for repair · 1', { exact: true })).toBeVisible();
    expect(await prepared()).toEqual([first.id]);
    await page.getByText('Local version history', { exact: true }).click();
    await expect(settings).toBeVisible();
    await reopen(page, app.password, 'First edit');
    await expect(badge).toHaveText('History shared');
    await editEntry(page, 'First edit', 'Second edit');
    await expect(page.getByText('Queued uploads · 2', { exact: true }).first()).toBeVisible();
    const second = await checkSaved(app, 'Second edit', 2);
    // The existing history stays shared without claiming delivery of this edit.
    await expect(badge).toHaveText('History shared');
    expect(second.parents).toEqual([first.id]);
    await show();
    await expect(share).toBeEnabled();
    await expect(page.getByText('Versions to share · 1', { exact: true })).toBeVisible();
    expect(await prepared()).toEqual([first.id]);
    await share.click();
    await expect(page.getByText('Versions available for repair · 2', { exact: true })).toBeVisible();
    await reopen(page, app.password, 'Second edit');
    await show();
    await expect(page.getByText('Versions available for repair · 2', { exact: true })).toBeVisible();
    expect(await prepared()).toEqual([first.id, second.id]);
    expect(await checkSaved(app, 'Second edit', 2)).toEqual(second);
    await catalog.evaluate(async () => {
        const cache = await window.revisionTest.open('FilesCache');
        const { network } = await window.networkAdmission.offlineRegistry(cache);
        try { await network.stop(network.shares[0]); }
        finally { network.close(); cache.db.close(); }
    });
    await reopen(page, app.password, 'Second edit');
    await expect(page.getByText('Queued uploads · 2', { exact: true }).first()).toBeVisible();
    await expect(badge).toHaveCount(0);
    await show();
    await expect(share).toBeEnabled();
    await expect(settings).toHaveCount(0);
});

test('an incomplete publication and a different copy of the same vault have no shared badge', async ({ page, context }) => {
    const app = await offlineEditor(page);
    const catalog = await context.newPage();
    await revisionFixture('admission', new URL(page.url()).origin)(catalog);
    await page.bringToFront();
    await reopen(page, app.password, 'Travel');
    await editEntry(page, 'Travel', 'Own edit');
    await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
    const first = await checkSaved(app, 'Own edit', 1);
    for (const incomplete of [true, false]) {
        await catalog.evaluate(async ({ incomplete, vaultId, id }) => {
            const { open, initialCopy, signRevision, allow } = window.revisionTest;
            const cache = await open('FilesCache');
            const { network, author } = await window.networkAdmission.offlineRegistry(cache);
            try {
                if (incomplete) {
                    // Simulate closing the tab after reserving the catalog slot.
                    await network.publish(vaultId, id);
                } else {
                    await network.stop(network.shares[0]);
                    const bytes = Uint8Array.of(1).buffer;
                    const revision = await signRevision(author, { vaultId, parents: [], timestamp: 1 }, bytes);
                    const share = await network.publish(vaultId, revision.revisionId);
                    await initialCopy(cache.db, network, share).save({ revision, bytes }, allow);
                }
            } finally { network.close(); cache.db.close(); }
        }, { incomplete, vaultId: app.target.vaultId, id: first.id });
        await reopen(page, app.password, 'Own edit');
        await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
        await openSyncPanel(page);
        await page.getByText('Local version history', { exact: true }).click();
        await expect(page.getByText('Saved versions · 1', { exact: true })).toBeVisible();
        if (incomplete) await expect(page.getByRole('button', { name: 'Share branch history' })).toBeEnabled();
        await expect(page.locator('.vault-share')).toHaveCount(0);
        await expect(page.getByText('History shared', { exact: true })).toHaveCount(0);
    }
});

test('offline history repair is visible only for a paired editing member', async ({ page, context }) => {
    await simulateOffline(page);
    const { password } = await openSettings(page);
    const other = await context.newPage();
    await revisionFixture('admission', new URL(page.url()).origin)(other);
    await other.evaluate(async () => {
        const { open, signer, proveNetworkMember, nonce } = window.revisionTest;
        const cache = await open('FilesCache');
        const { network } = await window.networkAdmission.offlineRegistry(cache);
        try {
            const [editor, storage, paired] = await Promise.all([signer(), signer(), signer()]);
            const { list } = network.roster;
            await network.changeMembers([...list.members,
                await proveNetworkMember(list, editor, list.epoch + 1),
                await proveNetworkMember(list, storage, list.epoch + 1, 'storage-only')
            ]);
            const device = (name: string, key: string) => ({ name, key, secret: nonce(), kind: 'desktop' });
            await cache.edit(store => store.add([
                device('Pine', editor.publicKey), device('Maple', storage.publicKey), device('Birch', paired.publicKey)
            ], ['device-sync-devices', 1]));
        } finally { network.close(); cache.db.close(); }
    });
    await other.close();
    await reopen(page, password, 'Travel');
    const enabled = await openSyncPanel(page);
    await enabled.check();
    const peer = (name: string) => page.locator('.device-sync__peer').filter({ hasText: name });
    const action = { name: 'Repair version history', exact: true, includeHidden: true };
    for (const name of ['Maple', 'Birch', 'Pine']) await expect(peer(name)).toBeVisible();
    await expect(peer('Pine').getByRole('button', action)).toBeVisible();
    await expect(peer('Pine').getByRole('button', action)).toBeDisabled();
    await expect(page.getByRole('button', action)).toHaveCount(1);
    await enabled.uncheck();
    await expect(page.getByRole('button', action)).toHaveCount(0);
});
