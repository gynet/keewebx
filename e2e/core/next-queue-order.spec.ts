import { expect, test } from '@playwright/test';
import { loadStorage } from './revision-fixture';

test('each destination keeps its own queued ancestors in parent-first order across reopen',
    { tag: '@queue-smoke' }, async ({ page }) => {
    await loadStorage(page);
    const result = await page.evaluate(async () => {
        const { open, signer, vault, nonce, allow, signRevision } = window.revisionTest;
        const [author, a, b] = await Promise.all([signer(), signer(), signer()]);
        const first = { peer: a.publicKey, vaultId: vault, grantId: nonce() };
        const second = { peer: b.publicKey, vaultId: vault, grantId: nonce() };
        const cache = await open();
        const { snapshots, queue } = cache.stores();
        const ids: string[] = [];
        await cache.save();
        await cache.authorizeStorage([first, second]);
        // Keep a local-only prefix. All clocks tie, and the last child must sort
        // before its parent in IndexedDB so a plain key scan cannot pass.
        for (let i = 0; i < 32; i++) {
            const bytes = Uint8Array.of(i).buffer;
            const revision = await signRevision(author, { vaultId: vault, timestamp: 1, parents: ids.slice(-1) }, bytes);
            await snapshots.putIfAbsent({ revision, bytes }, allow);
            ids.push(revision.revisionId);
            if (i >= 3 && ids[i] < ids[i - 1]) break;
        }
        const [oldest, parent, child] = ids.slice(-3);
        if (child >= parent) throw Error('Expected a child preceding its parent in key order');

        const tasks = [oldest, parent, child].map(revisionId => ({ ...first, revisionId, entryId: nonce() }));
        const single = { ...second, revisionId: child, entryId: nonce() };
        for (const row of [tasks[2], single, tasks[1], tasks[0]]) await queue.insert(row, allow);
        const list = (store: typeof queue) => Promise.all([store.list(vault, first.peer), store.list(vault, second.peer)]);
        const before = await list(queue);
        cache.db.close();
        const reopened = await open();
        try {
            return { expected: [tasks, [single]], before, after: await list(reopened.stores().queue) };
        } finally { reopened.db.close(); }
    });
    expect(result.before).toEqual(result.expected);
    expect(result.after).toEqual(result.expected);
});

test('a queued merge follows both branches and never restores a cancelled ancestor', async ({ page }) => {
    await loadStorage(page);
    const result = await page.evaluate(async () => {
        const { open, signer, vault, nonce, allow, signRevision } = window.revisionTest;
        const [author, receiver] = await Promise.all([signer(), signer()]);
        const target = { peer: receiver.publicKey, vaultId: vault, grantId: nonce() };
        const cache = await open();
        try {
            const { queue, snapshots } = cache.stores();
            await cache.save();
            await cache.authorizeStorage([target]);
            async function version(value: number, parents: string[]) {
                const bytes = Uint8Array.of(value).buffer;
                const revision = await signRevision(author, { vaultId: vault, timestamp: 1, parents }, bytes);
                await snapshots.putIfAbsent({ revision, bytes }, allow);
                return { ...target, revisionId: revision.revisionId, entryId: nonce() };
            }
            const root = await version(1, []);
            const left = await version(2, [root.revisionId]);
            const right = await version(3, [root.revisionId]);
            const merge = await version(4, [left.revisionId, right.revisionId]);
            for (const row of [merge, right, left, root]) await queue.insert(row, allow);
            const list = async () => (await queue.list(vault, target.peer)).map(row => row.entryId);
            const ordered = await list();
            if (!await queue.remove(left, allow)) throw Error('Expected one cancelled task');
            return { ordered, after: await list(), root, left, right, merge };
        } finally { cache.db.close(); }
    });
    const { ordered, after, root, left, right, merge } = result;
    expect(ordered).toHaveLength(4);
    expect(ordered[0]).toBe(root.entryId);
    expect(ordered.slice(1, 3).sort()).toEqual([left.entryId, right.entryId].sort());
    expect(ordered[3]).toBe(merge.entryId);
    expect(after).toEqual([root.entryId, right.entryId, merge.entryId]);
});
