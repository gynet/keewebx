import { expect, test } from '@playwright/test';
import { revisionFixture } from './revision-fixture';
import type { networkAdmission } from '../../extensions/keewebx-mesh/tests/revision-admission-fixture';

declare global {
    interface Window { networkAdmission: typeof networkAdmission }
}

const load = revisionFixture('admission');

test('offline repair copies only the missing ancestors of the saved tip, once', async ({ page }) => {
    await load(page);
    const result = await page.evaluate(async () => {
        const { initialize, offlineRegistry } = window.networkAdmission;
        const { open, allow, file, vault, fileRecords, signRevision, initialCopy, stagedHistory,
            recoverStagedParents, revisionGraph, failure } = window.revisionTest;
        await initialize();
        const cache = await open();
        const { network, author } = await offlineRegistry(cache);
        const local = cache.stores().snapshots;
        const history = { fileId: file, vaultId: vault, current: allow };
        const repair = () => recoverStagedParents(cache.db, history, new AbortController().signal);
        async function version(timestamp: number, parent?: string) {
            const bytes = Uint8Array.of(timestamp).buffer;
            const parents = parent ? [parent] : [];
            const revision = await signRevision(author, { vaultId: vault, timestamp, parents }, bytes);
            return { revision, bytes };
        }
        try {
            const root = await version(1);
            const first = await version(2, root.revision.revisionId);
            const second = await version(3, first.revision.revisionId);
            const tip = await version(4, second.revision.revisionId);
            const sibling = await version(5, first.revision.revisionId);
            const share = await network.publish(vault, root.revision.revisionId);
            await initialCopy(cache.db, network, share).save(root, allow);
            const staged = stagedHistory(cache.db, network, share);
            const refused = await failure(staged.save(second, allow));
            const empty = (await staged.list()).length;
            await local.putIfAbsent(root, allow);
            await local.putIfAbsent(tip, allow);
            const head = fileRecords(file, 'revisions', vault).key('local-head');
            await cache.edit(store => {
                store.put(tip.bytes, file);
                store.put(tip.revision.revisionId, head);
            });
            const waiting = await repair();
            for (const item of [first, second, sibling, second]) await staged.save(item, allow);
            const stagedCount = (await staged.list()).length;
            const recovered = await repair();
            const replay = await repair();
            const graph = await revisionGraph(vault, await local.list(vault));
            const [saved] = await cache.values(IDBKeyRange.only(file));
            const [selected] = await cache.values(IDBKeyRange.only(head));
            return { refused, empty, waiting, stagedCount, recovered, replay,
                local: graph.revisions.map(row => row.timestamp).sort(), pending: graph.pending.length,
                current: graph.heads.length === 1 && graph.heads[0] === selected && selected === tip.revision.revisionId,
                bytes: Array.from(new Uint8Array(saved as ArrayBuffer)) };
        } finally { network.close(); cache.db.close(); }
    });
    expect(result).toEqual({
        refused: 'missing staged parent', empty: 0, waiting: { repaired: 0, unresolved: 1 }, stagedCount: 3,
        recovered: { repaired: 2, unresolved: 0 }, replay: { repaired: 0, unresolved: 0 },
        local: [1, 2, 3, 4], pending: 0, current: true, bytes: [4]
    });
});

test('a second tab deleting the referring child before commit prevents an orphaned import', async ({ page }) => {
    await load(page);
    const result = await page.evaluate(async () => {
        const { initialize, offlineRegistry } = window.networkAdmission;
        const { open, allow, file, vault, fileRecords, signRevision, initialCopy,
            recoverStagedParents, failure } = window.revisionTest;
        await initialize();
        const cache = await open(), other = await open();
        const { network, author } = await offlineRegistry(cache);
        const original = cache.db.transaction.bind(cache.db);
        try {
            const bytes = Uint8Array.of(5).buffer;
            const root = await signRevision(author, { vaultId: vault, parents: [], timestamp: 1 }, bytes);
            const share = await network.publish(vault, root.revisionId);
            await initialCopy(cache.db, network, share).save({ revision: root, bytes }, allow);
            const child = await signRevision(author, { vaultId: vault, parents: [root.revisionId], timestamp: 2 }, bytes);
            const local = cache.stores().snapshots;
            await local.putIfAbsent({ revision: child, bytes }, allow);
            let removal: Promise<void> | undefined;
            cache.db.transaction = (...args) => {
                if (!removal && args[1] === 'readwrite') {
                    const key = fileRecords(file, 'revisions', vault).key('metadata', child.revisionId);
                    removal = other.edit(store => store.delete(key));
                }
                return original(...args);
            };
            const history = { fileId: file, vaultId: vault, current: allow };
            const error = await failure(recoverStagedParents(cache.db, history, new AbortController().signal));
            await removal;
            return { error, count: (await local.list(vault)).length };
        } finally {
            cache.db.transaction = original;
            network.close();
            cache.db.close();
            other.db.close();
        }
    });
    expect(result).toEqual({ error: 'history changed', count: 0 });
});

test('local removal clears only that publication while stopping a share preserves its staged history', async ({ page }) => {
    await load(page);
    const result = await page.evaluate(async () => {
        const { open, allow, vault, nonce, signRevision, initialCopy, stagedHistory } = window.revisionTest;
        const cache = await open();
        const { network, author } = await window.networkAdmission.offlineRegistry(cache);
        async function stage(vaultId: string) {
            const bytes = Uint8Array.of(8).buffer;
            const revision = await signRevision(author, { vaultId, timestamp: 1, parents: [] }, bytes);
            const share = await network.publish(vaultId, revision.revisionId);
            await initialCopy(cache.db, network, share).save({ revision, bytes }, allow);
            const child = await signRevision(author, { vaultId, timestamp: 2, parents: [revision.revisionId] }, bytes);
            await stagedHistory(cache.db, network, share).save({ revision: child, bytes }, allow);
            const root = ['device-sync-network', share.networkId, 'initial', share.originalOwner + '/' + share.shareId];
            const range = IDBKeyRange.bound(root, [...root, []]);
            return { share, records: () => cache.keys(range), id: child.revisionId };
        }
        try {
            const removed = await stage(vault);
            const retained = await stage(nonce());
            const before = await retained.records();
            await network.setRemoved(removed.share, true);
            const sibling = await stagedHistory(cache.db, network, retained.share).read(retained.id);
            await network.stop(retained.share);
            const after = await retained.records();
            return { cleared: (await removed.records()).length, sibling: sibling?.revision.revisionId === retained.id,
                count: before.length, unchanged: indexedDB.cmp(before, after) === 0 };
        } finally { network.close(); cache.db.close(); }
    });
    expect(result).toEqual({ cleared: 0, sibling: true, count: 3, unchanged: true });
});
