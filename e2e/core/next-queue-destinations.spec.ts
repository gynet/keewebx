import { expect, test, type Locator } from '@playwright/test';
import { checkSaved, editEntry, goOnline, historyRows, offlineEditor, openSettings, openSyncPanel, reopen, simulateOffline } from './queue-editor';
import { relay } from './loopback-relay';
import { connectDelivery } from './queue-delivery';
import { configuredDevices } from './queue-target';
import { revisionFixture } from './revision-fixture';

test.use({ serviceWorkers: 'block' });

async function openSharing(vault: Locator) {
    await expect(vault.locator('.vault-owner')).toHaveText(['Original owner · Desktop browser (This device)']);
    const sharing = vault.locator('details.vault-sharing');
    await expect(sharing).toHaveJSProperty('open', false);
    const summary = sharing.locator('summary');
    await expect(summary).toHaveText('Manage sharing');
    await summary.click();
    await expect(sharing).toHaveJSProperty('open', true);
    return sharing;
}

test('an offline storage choice survives reload and stopping the destination keeps local history',
    { tag: '@queue-smoke' }, async ({ page, context }) => {
    await simulateOffline(page);
    const { db, password, vault } = await openSettings(page);
    const { other, target, selection } = await configuredDevices(page, db.getDefaultGroup().uuid.id);
    await reopen(page, password, 'Travel');
    await (await openSyncPanel(page)).check();
    const backup = vault.getByRole('checkbox', { name: 'Send new versions of Tasks to Studio', exact: true });
    const studio = page.locator('.device-sync__peer').filter({ hasText: 'Studio' });
    const tablet = page.locator('.device-sync__peer').filter({ hasText: 'Tablet' });
    const selected = 'Open vaults using this device for storage · 1';
    await expect(backup).toBeVisible();
    await expect(backup).not.toBeChecked();
    for (const device of [studio, tablet]) {
        await expect(device.locator('.device-sync__member')).toBeVisible();
        await expect(device).not.toContainText('Open vaults using this device for storage');
    }
    await expect(vault.getByLabel('Sync Tasks with Studio', { exact: true })).toHaveCount(0);
    await expect(vault.getByLabel('Send new versions of Tasks to Tablet', { exact: true })).toHaveCount(0);
    await backup.click();
    await expect(backup).toBeChecked();
    await expect(studio).toContainText(selected);
    await expect(tablet).not.toContainText(selected);
    await expect(vault).toContainText('Queued uploads · 0');
    const grantId = await selection();
    if (!grantId) throw Error('Missing saved destination');
    const rows = () => historyRows({ other, target: { ...target, grantId } });
    await reopen(page, password, 'Travel');
    const destination = page.locator('.vault-storage');
    await expect(destination).toHaveText('Storage destination selected');
    await context.setOffline(true);
    await editEntry(page, 'Travel', 'Offline edit');
    await expect.poll(rows).toEqual({ queued: 1, snapshots: 1, receipts: 0 });
    await expect(destination).toHaveText('Queued uploads · 1');
    await expect(destination).toHaveAttribute('title', 'Storage receipts for this version · 0 of 1');
    await openSyncPanel(page);
    await expect(backup).toBeChecked();
    await expect(studio).toContainText(selected);
    await expect(vault).toContainText('Queued uploads · 1');
    await expect(vault).toContainText('Storage receipts for this version · 0 of 1');

    async function stop(confirm: boolean) {
        const [message] = await Promise.all([
            page.waitForEvent('dialog').then(async dialog => {
                if (confirm) await dialog.accept();
                else await dialog.dismiss();
                return dialog.message();
            }),
            backup.click()
        ]);
        expect(message).toContain('Studio');
    }
    await stop(false);
    await expect(backup).toBeChecked();
    expect(await selection()).toBe(grantId);
    expect(await rows()).toEqual({ queued: 1, snapshots: 1, receipts: 0 });
    const enabled = page.getByLabel('Enable device sync');
    await enabled.uncheck();
    await expect(vault).toContainText('Queued uploads · 1');
    await expect(backup).toBeEnabled();
    await stop(true);
    await expect(backup).not.toBeChecked();
    await expect(studio).not.toContainText(selected);
    await expect(vault).not.toContainText('Queued uploads');
    await expect(vault).not.toContainText('Storage receipts');
    expect(await selection()).toBeUndefined();
    expect(await rows()).toEqual({ queued: 0, snapshots: 1, receipts: 0 });
    // Pausing hides every device indicator. Re-enable before checking removal.
    await enabled.check();
    await expect(backup).not.toBeChecked();
    await page.getByRole('button', { name: 'Back to vault', exact: true }).click();
    await expect(page.locator('.entry-row').filter({ hasText: 'Offline edit' })).toBeVisible();
    await expect(destination).toHaveCount(0);
});

test('storage receipts stay visible after delivery but never apply to a draft or a later save', async ({ page }) => {
    const app = await offlineEditor(page);
    await reopen(page, app.password, 'Travel');
    await editEntry(page, 'Travel', 'First edit');
    const destination = page.locator('.vault-storage');
    await expect(destination).toHaveText('Queued uploads · 1');
    const first = await checkSaved(app, 'First edit', 1);
    const { replay } = await connectDelivery(app);
    expect((await replay(first.id)).confirmed).toBe(true);
    const confirmed = 'Storage receipts for this version · 1 of 1';
    await expect(destination).toHaveText(confirmed);
    await reopen(page, app.password, 'First edit');
    await expect(destination).toHaveText(confirmed);

    await page.locator('.entry-row').filter({ hasText: 'First edit' }).click();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const editor = page.locator('.entry-editor');
    await editor.getByLabel('Title', { exact: true }).fill('Next edit');
    await expect(destination).toHaveText('Storage destination selected');
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(destination).toHaveText('Queued uploads · 1');
    await expect(destination).toHaveAttribute('title', 'Storage receipts for this version · 0 of 1');
});

test('one vault row lists every eligible device while paired devices stay compact', async ({ page, context }) => {
    await simulateOffline(page);
    const { password, vault } = await openSettings(page);
    const other = await context.newPage();
    await revisionFixture('storage', new URL(page.url()).origin)(other);
    await other.evaluate(async () => {
        const { open, signer, nonce } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const [laptop, node] = await Promise.all([signer(), signer()]);
            await cache.edit(store => store.add([
                { key: laptop.publicKey, name: 'Laptop', kind: 'desktop', secret: nonce() },
                { key: node.publicKey, name: 'Archive', kind: 'headless', secret: nonce() }
            ], ['device-sync-devices', 1]));
        } finally { cache.db.close(); }
    });
    await other.close();
    await reopen(page, password, 'Travel');
    await (await openSyncPanel(page)).check();
    const peers = page.getByRole('region', { name: 'Paired devices' });
    await expect(peers.locator('.device-sync__member-name strong')).toHaveText(['Laptop', 'Archive']);
    await expect(peers.locator('.device-sync__member [data-presence]')).toHaveCount(2);
    await expect(peers.locator('.vault-owner, details.vault-sharing, .shared-vaults, input[type=checkbox]')).toHaveCount(0);
    await expect(peers).not.toContainText('Pairing alone does not send files.');
    const sharing = await openSharing(vault);
    await expect(sharing.getByRole('checkbox')).toHaveCount(2);
    for (const name of ['Laptop', 'Archive']) {
        const share = sharing.getByRole('checkbox', { name: 'Share Tasks with ' + name, exact: true });
        await expect(share).not.toBeChecked();
        await expect(share).toBeDisabled();
    }
    await expect(sharing.getByText('Two-way sync', { exact: true })).toBeVisible();
    await expect(sharing.getByText('Encrypted backup', { exact: true })).toBeVisible();
    await expect(vault.locator('.vault-headless')).toHaveCount(0);
    await expect(vault).not.toContainText('Backup confirmed for this version');
});

test('headless nodes only offer configured storage or explicit copy sharing', async ({ page }) => {
    await simulateOffline(page);
    const { db, password, vault } = await openSettings(page);
    await configuredDevices(page, db.getDefaultGroup().uuid.id);
    await reopen(page, password, 'Travel');
    await (await openSyncPanel(page)).check();
    await expect(vault.getByLabel('Send new versions of Tasks to Studio')).toBeEnabled();
    const sharing = await openSharing(vault);
    await expect(sharing.getByRole('checkbox')).toHaveCount(1);
    await expect(vault.getByLabel('Share Tasks with Studio', { exact: true })).toHaveCount(0);
    await expect(sharing.getByLabel('Share Tasks with Tablet', { exact: true })).toBeDisabled();
    await expect(vault.getByLabel('Sync Tasks with Tablet', { exact: true })).toHaveCount(0);
    await expect(page.locator('.vault-headless')).toHaveCount(0);
});

test('changing a device type updates the vault choice and sharing alone never confirms a backup', async ({ page }) => {
    await simulateOffline(page);
    await relay().install(page.context());
    const { db, password, vault } = await openSettings(page);
    await configuredDevices(page, db.getDefaultGroup().uuid.id);
    await reopen(page, password, 'Travel');
    const enabled = await openSyncPanel(page);
    await page.getByText('Advanced settings', { exact: true }).click();
    await page.getByLabel('Device discovery relays (wss://)').fill('wss://relay.example.test');
    await page.getByLabel('STUN servers (stun:)').fill('');
    await page.getByRole('button', { name: 'Save connection settings' }).click();
    await enabled.check();
    const kind = page.getByLabel('Device type for Tablet', { exact: true });
    async function label(value: string) {
        await kind.selectOption(value);
        await expect(kind).toHaveValue(value);
    }
    await label('desktop');
    await goOnline(page);
    const sharing = await openSharing(vault);
    await expect(sharing).toContainText('Two-way sync');
    await expect(vault.locator('details.vault-links')).toHaveJSProperty('open', false);
    await label('headless');
    await expect(sharing).toContainText('Encrypted backup');
    await expect(vault.locator('details.vault-links')).toHaveCount(0);
    const share = sharing.getByRole('checkbox', { name: 'Share Tasks with Tablet', exact: true });
    await expect(share).toBeEnabled();
    await expect(share).not.toBeChecked();
    // The discovery fixture has no corresponding node. An explicit grant
    // alone must not count as delivery or create an editor waiting for sync.
    await share.click();
    await expect(share).toBeChecked();
    const node = vault.locator('.vault-headless');
    await expect(node).toHaveAttribute('data-backup', 'unconfirmed');
    await expect(node).not.toHaveAttribute('data-presence', 'online');
    await expect(node).toContainText('Backup not confirmed');
    await expect(vault).not.toContainText('Browser storage · Mesh off');
    await expect(vault).not.toContainText('Waiting for the other device');
    await page.getByRole('button', { name: 'Back to vault', exact: true }).click();
    const summary = page.locator('.side__content > .vault-headless');
    await expect(summary).toHaveAttribute('data-backup', 'unconfirmed');
    await expect(summary).toContainText('Tablet');
    await expect(page.locator('.vault-p2p')).toHaveCount(0);
});
