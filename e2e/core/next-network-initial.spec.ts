import { expect, test } from '@playwright/test';
import { revisionFixture } from './revision-fixture';
import type { networkAdmission } from '../../extensions/device-sync/tests/revision-admission-fixture';

declare global {
    interface Window { networkAdmission: typeof networkAdmission }
}

const load = revisionFixture('admission');

test('two tabs repair one referenced parent once and leave unrelated history gaps pending', async ({ page, context }) => {
    const tabs = [page, await context.newPage()];
    await Promise.all(tabs.map(load));
    const pin = await page.evaluate(async () => {
        const { initialize, device } = window.networkAdmission;
        const { open, openNetwork, networkStorage, nonce, allow, vault, signRevision, initialCopy } = window.revisionTest;
        await initialize();
        const cache = await open();
        const author = await device(cache);
        const pin = { networkId: nonce(), adminKey: author.publicKey };
        const network = await openNetwork(pin, author, networkStorage(cache.db, pin.networkId), allow, 'create');
        const bytes = Uint8Array.of(11).buffer;
        const revision = await signRevision(author, { vaultId: vault, timestamp: 1, parents: [] }, bytes);
        const share = await network.publish(vault, revision.revisionId);
        await initialCopy(cache.db, network, share).save({ revision, bytes }, allow);
        for (const parent of [revision.revisionId, nonce()]) {
            const bytes = Uint8Array.of(22).buffer;
            const child = await signRevision(author, { vaultId: vault, timestamp: 2, parents: [parent] }, bytes);
            await cache.stores().snapshots.putIfAbsent({ revision: child, bytes }, allow);
        }
        network.close();
        cache.db.close();
        return pin;
    });
    const results = await Promise.all(tabs.map(tab => tab.evaluate(async pin => {
        const { open, openNetwork, networkStorage, file, vault, allow, repairParents } = window.revisionTest;
        const cache = await open();
        const author = await window.networkAdmission.device(cache);
        const network = await openNetwork(pin, author, networkStorage(cache.db, pin.networkId), allow);
        try {
            const local = { fileId: file, vaultId: vault, current: allow };
            const result = await repairParents(cache.db, network, [local], new AbortController().signal, allow);
            return { ...result, count: (await cache.stores().snapshots.list(vault)).length };
        } finally { network.close(); cache.db.close(); }
    }, pin)));
    expect(results.map(result => result.repaired).sort()).toEqual([0, 1]);
    for (const result of results) expect(result).toMatchObject({ count: 3, unresolved: 1 });
    await page.reload();
    const state = await page.evaluate(async () => {
        const { open, file, vault, revisionGraph } = window.revisionTest;
        const cache = await open();
        const graph = await revisionGraph(vault, await cache.stores().snapshots.list(vault));
        const [saved] = await cache.values(IDBKeyRange.only(file));
        cache.db.close();
        return { file: Array.from(new Uint8Array(saved as ArrayBuffer)), pending: graph.pending.length,
            heads: graph.heads.length, missing: graph.missing.length };
    });
    expect(state).toEqual({ file: [1], pending: 1, heads: 1, missing: 1 });
});
