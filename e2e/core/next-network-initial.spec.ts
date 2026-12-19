import { expect, test } from '@playwright/test';
import { revisionFixture } from './revision-fixture';
import type { networkAdmission } from '../../extensions/keewebx-mesh/tests/revision-admission-fixture';

declare global {
    interface Window { networkAdmission: typeof networkAdmission }
}

const load = revisionFixture('admission');

test('resuming an interrupted publication fills the same slot without opening discovery', async ({ page }) => {
    await load(page);
    const result = await page.evaluate(async () => {
        const { localProfile, offlineRegistry } = window.networkAdmission;
        const { vault, signRevision, failure } = window.revisionTest;
        const { cache, identity, activity, session } = await localProfile();
        const { network } = await offlineRegistry(cache);
        const bytes = Uint8Array.of(33, 44).buffer;
        const sign = (timestamp: number) => signRevision(identity, { vaultId: vault, timestamp, parents: [] }, bytes);
        const revision = await sign(1);
        const share = await network.publish(vault, revision.revisionId);
        const generation = network.generation;
        network.close();
        const host = session();
        try {
            const restored = await host.open();
            const missing = await host.readInitial(share) === undefined;
            const mismatch = await failure(host.publishInitial({ revision: await sign(2), bytes }));
            const resumed = await host.publishInitial({ revision, bytes });
            const duplicate = await host.publishInitial({ revision, bytes });
            const saved = await host.readInitial(share);
            return { missing, mismatch, writes: restored!.generation - generation, discovery: activity.opened,
                same: [resumed, duplicate].every(item => item.shareId === share.shareId),
                bytes: saved && Array.from(new Uint8Array(saved.bytes)) };
        } finally { host.close(); cache.db.close(); }
    });
    expect(result).toEqual({ missing: true, mismatch: 'vault already shared', writes: 0,
        discovery: 0, same: true, bytes: [33, 44] });
});

test('two tabs repair one referenced parent once and leave unrelated history gaps pending', async ({ page, context }) => {
    const tabs = [page, await context.newPage()];
    await Promise.all(tabs.map(load));
    await page.evaluate(async () => {
        const { initialize, offlineRegistry } = window.networkAdmission;
        const { open, nonce, allow, vault, signRevision, initialCopy } = window.revisionTest;
        await initialize();
        const cache = await open();
        const { network, author } = await offlineRegistry(cache);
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
    });
    const results = await Promise.all(tabs.map(tab => tab.evaluate(async () => {
        const { open, file, vault, allow, recoverStagedParents } = window.revisionTest;
        const cache = await open();
        try {
            const local = { fileId: file, vaultId: vault, current: allow };
            const result = await recoverStagedParents(cache.db, local, new AbortController().signal);
            return { ...result, count: (await cache.stores().snapshots.list(vault)).length };
        } finally { cache.db.close(); }
    })));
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
