import { expect, test } from '@playwright/test';
import { loadStorage } from './revision-fixture';

test.beforeEach(async ({ page }) => loadStorage(page));

test('only an explicit storage grant for this author and the exact saved bytes can stage a snapshot', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, snapshot, signer, vault, file, nonce, allow, failure, fileRecords } = window.revisionTest;
        const cache = await open();
        await cache.save();
        const { queue } = cache.stores();
        const signed = await snapshot(new Uint8Array([1]).buffer);
        const author = signed.revision.deviceId;
        const row = { peer: (await signer()).publicKey, vaultId: vault, grantId: nonce() };
        const grant = { scope: vault, key: row.peer, grantId: row.grantId };
        await cache.authorize([row]);
        const live = await failure(queue.stage(grant, author, signed, allow));
        await cache.authorizeStorage([row]);
        const wrong = await failure(queue.stage(grant, (await signer()).publicKey, signed, allow));
        await cache.edit(store => store.put(new Uint8Array([2]).buffer, file));
        const changed = await failure(queue.stage(grant, author, signed, allow));
        return { live, wrong, changed, written: await cache.keys(fileRecords(file).range()) };
    });
    expect(result).toEqual({ live: 'stale grant', wrong: 'revision author', changed: 'changed on disk', written: [] });
});

test('locking after the queue write rolls back the payload, metadata and queue together', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, snapshot, signer, vault, file, nonce, failure, fileRecords } = window.revisionTest;
        const cache = await open();
        await cache.save();
        const { queue } = cache.stores();
        const data = await snapshot(new Uint8Array([1]).buffer);
        const key = (await signer()).publicKey, grantId = nonce();
        await cache.authorizeStorage([{ peer: key, vaultId: vault, grantId }]);
        let locked = false;
        const guard = () => { if (locked) throw Error('locked'); };
        const add = IDBObjectStore.prototype.add;
        IDBObjectStore.prototype.add = function (...args) {
            const request = add.apply(this, args);
            if (this.transaction.db === cache.db && Array.isArray(args[1]) && args[1].includes('queue')) {
                request.addEventListener('success', () => { locked = true; });
            }
            return request;
        };
        try {
            const reason = await failure(queue.stage({ key, scope: vault, grantId }, data.revision.deviceId, data, guard));
            return { reason, written: await cache.keys(fileRecords(file).range()) };
        } finally {
            IDBObjectStore.prototype.add = add;
        }
    });
    expect(result).toEqual({ reason: 'locked', written: [] });
});

test('a lost acknowledgement cannot retire the queue, and durable receipts survive reopen without reupload', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, signer, vault, file, nonce, allow, failure, signRevision, revisionNode, revisionQueue, fileRecords } =
            window.revisionTest;
        const cache = await open();
        await cache.save();
        await cache.save('destination');
        const { snapshots, queue } = cache.stores();
        const me = await signer(), other = await signer();
        const author = me.publicKey, peer = other.publicKey, grantId = nonce();
        const grant = { key: peer, scope: vault, grantId };
        await cache.authorizeStorage([{ peer, vaultId: vault, grantId }]);
        const bytes = new Uint8Array([1]).buffer;
        const sign = () => signRevision(me, { vaultId: vault, parents: [], timestamp: 1 }, bytes);
        const revision = await sign();
        const stage = (input: typeof revision) => queue.stage(grant, author, { bytes, revision: input }, allow);
        const first = await stage(revision);
        const duplicate = await stage(await sign());
        const outbox = revisionQueue(queue, snapshots, author, () => grantId);
        const [row] = await outbox.pending(vault, peer);
        const node = revisionNode(cache.stores('destination').snapshots, other, vault, () => grantId);
        const upload = () => outbox.retry(row, {
            peer, async publish(requestId, snapshot, guard, beforePayload) {
                await beforePayload();
                guard();
                return { ...await node.put(author, requestId, snapshot), extra: 'untrusted' };
            }
        });
        const remove = IDBObjectStore.prototype.delete;
        IDBObjectStore.prototype.delete = function (key) {
            const request = remove.call(this, key);
            const tx = this.transaction;
            if (tx.db === cache.db && Array.isArray(key) && key.includes('queue')) {
                request.addEventListener('success', () => tx.abort());
            }
            return request;
        };
        let failureReason: string;
        try {
            failureReason = await failure(upload());
        } finally {
            IDBObjectStore.prototype.delete = remove;
        }
        const rollback = [await queue.has(row), await queue.stored(grant, revision)];
        const retried = await upload();
        cache.db.close();
        const reopened = await open();
        const next = reopened.stores().queue;
        const confirmed = await next.stored(grant, revision);
        const restaged = await next.stage(grant, author, { bytes, revision: await sign() }, allow);
        const pending = await next.list(vault, peer);
        const record = fileRecords(file, 'revisions', vault, 'stored').key(peer, revision.revisionId);
        const [proof] = await reopened.values(IDBKeyRange.only(record)) as [Record<string, string>];
        await reopened.edit(store => store.put({ ...proof, requestId: nonce() }, record));
        const forged = await failure(next.stored(grant, revision));
        const forgedStage = await failure(next.stage(grant, author, { bytes, revision }, allow));
        await reopened.edit(store => store.put(proof, record));
        await reopened.authorizeStorage([{ peer, vaultId: vault, grantId: nonce() }]);
        const revoked = await next.stored(grant, revision);
        return { first, duplicate, failureReason, rollback, retried, confirmed, restaged, pending,
            fields: Object.keys(proof).sort(), forged, forgedStage, revoked };
    });
    expect(result).toEqual({
        first: true, duplicate: false, failureReason: 'AbortError', rollback: [true, false],
        retried: true, confirmed: true, restaged: false, pending: [],
        fields: ['grantId', 'requestId', 'revisionId', 'signature'], forged: 'signature', forgedStage: 'signature', revoked: false
    });
});

test('two tabs signing the same version keep one immutable payload and one upload per destination', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, signer, vault, file, nonce, allow, signRevision, fileRecords, revokeUploads, vaultStateKey } =
            window.revisionTest;
        const a = await open(), b = await open();
        await a.save();
        const me = await signer(), bytes = new Uint8Array([1]).buffer;
        const sign = () => signRevision(me, { vaultId: vault, parents: [], timestamp: 1 }, bytes);
        const [left, right] = await Promise.all([sign(), sign()]);
        const key = (await signer()).publicKey, other = (await signer()).publicKey;
        const target = { key, scope: vault, grantId: nonce() };
        const sibling = { key: other, scope: vault, grantId: nonce() };
        const record = { peers: [], storageGrants: [target, sibling] };
        await a.edit(store => store.put(record, vaultStateKey(file)));
        const { queue, snapshots } = a.stores();
        const results = await Promise.all([
            queue.stage(target, me.publicKey, { bytes, revision: left }, allow),
            b.stores().queue.stage(target, me.publicKey, { bytes, revision: right }, allow)
        ]);
        const extra = await queue.stage(sibling, me.publicKey, { bytes, revision: left }, allow);
        const records = fileRecords(file, 'revisions', vault);
        const stored = await snapshots.list(vault);
        const kept = stored[0].signature === (results[0] ? left : right).signature;
        const before = (await a.keys(records.range('queue'))).length;
        await b.edit(store => {
            // Both confirmations and pending work must be scoped to the same grant.
            for (const grant of record.storageGrants) {
                store.put({ grantId: grant.grantId }, records.key('stored', grant.key, nonce()));
            }
            revokeUploads(store, file, record, key, vault);
            store.put(record, vaultStateKey(file));
        });
        return {
            results: results.sort(), extra, kept, before, versions: stored.length,
            payloads: (await a.keys(records.range('payload'))).length,
            removed: (await a.keys(records.range('queue', key))).length,
            retained: (await queue.list(vault, other)).length,
            removedProofs: (await a.keys(records.range('stored', key))).length,
            retainedProofs: (await a.keys(records.range('stored', other))).length
        };
    });
    expect(result).toEqual({
        results: [false, true], extra: true, kept: true, before: 2, versions: 1,
        payloads: 1, removed: 0, retained: 1, removedProofs: 0, retainedProofs: 1
    });
});
