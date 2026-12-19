import { expect, test } from '@playwright/test';
import { editEntry, historyRows, openSettings, openSyncPanel, reopen, simulateOffline } from './queue-editor';
import { configuredDevices } from './queue-target';

test.use({ serviceWorkers: 'block' });

test('an offline storage choice survives reload and stopping the destination keeps local history',
    { tag: '@queue-smoke' }, async ({ page, context }) => {
    await simulateOffline(page);
    const { db, password, vault } = await openSettings(page);
    const { other, target, selection } = await configuredDevices(page, db.getDefaultGroup().uuid.id);
    await reopen(page, password, 'Travel');
    await (await openSyncPanel(page)).check();
    const backup = vault.getByRole('checkbox', { name: 'Send new versions of Tasks to Studio', exact: true });
    await expect(backup).toBeVisible();
    await expect(backup).not.toBeChecked();
    await expect(vault.getByLabel('Sync Tasks with Studio', { exact: true })).toHaveCount(0);
    await expect(vault.getByLabel('Send new versions of Tasks to Tablet', { exact: true })).toHaveCount(0);
    await backup.click();
    await expect(backup).toBeChecked();
    await expect(vault).toContainText('Queued uploads · 0');
    const grantId = await selection();
    if (!grantId) throw Error('Missing saved destination');
    const rows = () => historyRows({ other, target: { ...target, grantId } });
    await reopen(page, password, 'Travel');
    await context.setOffline(true);
    await editEntry(page, 'Travel', 'Offline edit');
    await expect.poll(rows).toEqual({ queued: 1, snapshots: 1, receipts: 0 });
    await openSyncPanel(page);
    await expect(backup).toBeChecked();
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
    await page.getByLabel('Enable P2P sync').uncheck();
    await expect(vault).toContainText('Queued uploads · 1');
    await expect(backup).toBeEnabled();
    await stop(true);
    await expect(backup).not.toBeChecked();
    await expect(vault).not.toContainText('Queued uploads');
    await expect(vault).not.toContainText('Storage receipts');
    expect(await selection()).toBeUndefined();
    expect(await rows()).toEqual({ queued: 0, snapshots: 1, receipts: 0 });
});

test('a storage node has no two-way invitation and an ordinary device waits for connectivity', async ({ page }) => {
    await simulateOffline(page);
    const { db, password, vault } = await openSettings(page);
    await configuredDevices(page, db.getDefaultGroup().uuid.id);
    await reopen(page, password, 'Travel');
    await (await openSyncPanel(page)).check();
    await expect(vault.getByLabel('Send new versions of Tasks to Studio')).toBeEnabled();
    for (const name of ['Studio', 'Tablet']) {
        const device = page.locator('.device-sync__peer').filter({ hasText: name });
        await device.getByText('Shared vaults', { exact: true }).click();
    }
    await expect(page.getByLabel('Share Tasks with Studio', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('Share Tasks with Tablet', { exact: true })).toBeDisabled();
    await expect(vault.getByLabel('Sync Tasks with Tablet', { exact: true })).toBeDisabled();
});
