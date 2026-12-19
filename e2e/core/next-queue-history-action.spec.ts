import { expect, test } from '@playwright/test';
import type { networkAdmission } from '../../extensions/keewebx-mesh/tests/revision-admission-fixture';
import { openSettings, openSyncPanel, reopen, simulateOffline } from './queue-editor';
import { revisionFixture } from './revision-fixture';

declare global {
    interface Window { networkAdmission: typeof networkAdmission }
}

test.use({ serviceWorkers: 'block' });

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
    await (await openSyncPanel(page)).check();
    const peer = (name: string) => page.locator('.device-sync__peer').filter({ hasText: name });
    for (const name of ['Maple', 'Birch', 'Pine']) {
        await peer(name).getByText('Shared vaults', { exact: true }).click();
    }
    const action = { name: 'Repair version history', exact: true };
    await expect(peer('Pine').getByRole('button', action)).toBeDisabled();
    await expect(page.getByRole('button', { ...action, includeHidden: true })).toHaveCount(1);
});
