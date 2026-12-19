import { expect, test } from '@playwright/test';
import { openSettings, openSyncPanel, reopen, simulateOffline } from './queue-editor';
import { revisionFixture } from './revision-fixture';
import type { networkAdmission } from '../../extensions/keewebx-mesh/tests/revision-admission-fixture';

declare global {
    interface Window { networkAdmission: typeof networkAdmission }
}

test.use({ serviceWorkers: 'block' });

test('offline unlock repairs a staged parent before opening settings and preserves the edited vault',
    { tag: '@queue-smoke' }, async ({ page, context }) => {
        await simulateOffline(page);
        const { db, vault, password, enabled } = await openSettings(page);
        const setup = await context.newPage();
        await revisionFixture('admission', new URL(page.url()).origin)(setup);
        // The editor already has the newer KDBX. Stage its predecessor as
        // if a catalog transfer finished while the editor was closed.
        db.getDefaultGroup().entries[0].fields.set('Title', 'Earlier title');
        const earlier = Array.from(new Uint8Array(await db.save()));
        const target = await setup.evaluate(async ({ root, earlier }) => {
            const { open, initialCopy, allow, vaultScope, signRevision } = window.revisionTest;
            const cache = await open('FilesCache');
            try {
                const files = (await cache.keys()).filter((key): key is string => typeof key === 'string');
                if (files.length !== 1) throw Error('expected a single synthetic file');
                const [file] = files;
                const [current] = await cache.values(IDBKeyRange.only(file));
                if (!(current instanceof ArrayBuffer)) throw Error('missing current KDBX');
                const { network, author } = await window.networkAdmission.offlineRegistry(cache);
                const vaultId = await vaultScope(root);
                const bytes = Uint8Array.from(earlier).buffer;
                const revision = await signRevision(author, { vaultId, timestamp: 1, parents: [] }, bytes);
                const share = await network.publish(vaultId, revision.revisionId);
                await initialCopy(cache.db, network, share).save({ revision, bytes }, allow);
                network.close();
                const child = await signRevision(author, { vaultId, timestamp: 2, parents: [revision.revisionId] }, current);
                await cache.stores(file, vaultId).snapshots.putIfAbsent({ revision: child, bytes: current }, allow);
                return { file, vaultId };
            } finally { cache.db.close(); }
        }, { root: db.getDefaultGroup().uuid.id, earlier });
        await page.bringToFront();
        const summary = vault.locator('summary').filter({ hasText: 'Local version history' });
        await summary.click();
        await expect(vault).toContainText('Versions waiting for ancestors · 1');
        await summary.click();
        await enabled.check();
        await reopen(page, password, 'Travel');
        await expect.poll(() => setup.evaluate(async ({ file, vaultId }) => {
            const cache = await window.revisionTest.open('FilesCache');
            try { return (await cache.stores(file, vaultId).snapshots.list(vaultId)).length; }
            finally { cache.db.close(); }
        }, target)).toBe(2);
        await setup.close();
        await openSyncPanel(page);
        await summary.click();
        await expect(vault).toContainText('Saved versions · 2');
        await expect(vault).toContainText('Complete branches · 1');
        await expect(vault).toContainText('Versions waiting for ancestors · 0');
    });
