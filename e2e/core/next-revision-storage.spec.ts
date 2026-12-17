import { expect, test as base, type Page } from '@playwright/test';
import { revisionFixture } from './revision-fixture';
import type { revisionTest } from '../../extensions/device-sync/tests/revision-storage-fixture';

declare global {
    interface Window { revisionTest: typeof revisionTest }
}

const loadFixture = revisionFixture('storage');
const test = base.extend({
    page: async ({ page }, use) => {
        await loadFixture(page);
        await use(page);
    }
});

test('browser restart preserves the exact signed bytes and only the five queue IDs', async ({ playwright, browserName }, info) => {
    const profile = info.outputPath('revision-profile');
    async function run<T>(work: (page: Page) => Promise<T>) {
        const context = await playwright[browserName].launchPersistentContext(profile, {
            ...info.project.use.launchOptions, headless: true
        });
        try {
            const page = await context.newPage();
            await loadFixture(page);
            return await work(page);
        } finally {
            await context.close();
        }
    }
    const expected = await run(page => page.evaluate(async () => {
        const { open, snapshot, signer, nonce, vault, allow } = window.revisionTest;
        const cache = await open();
        await cache.save();
        const { snapshots, queue } = cache.stores();
        const { revision, bytes } = await snapshot(new Uint8Array([0, 128, 255, 0, 42]).buffer);
        const writing = snapshots.putIfAbsent({ revision, bytes }, allow);
        new Uint8Array(bytes).fill(1);
        await writing;
        const entry = { vaultId: vault, peer: (await signer()).publicKey, revisionId: revision.revisionId,
            grantId: nonce(), entryId: nonce() };
        await cache.authorize([entry]);
        const input = { ...entry, extra: 'must not persist' };
        const inserting = queue.insert(input, allow);
        input.grantId = nonce();
        if (!await inserting) throw Error('New entry was not inserted');
        cache.db.close();
        return { revision, entry };
    }));
    const actual = await run(page => page.evaluate(async entry => {
        const { open, file, fileRecords, vault } = window.revisionTest;
        const cache = await open();
        const { snapshots, queue } = cache.stores();
        const first = await snapshots.read(vault, entry.revisionId);
        if (!first) throw Error('Missing persisted snapshot');
        new Uint8Array(first.bytes).fill(2);
        const second = await snapshots.read(vault, entry.revisionId);
        if (!second) throw Error('Missing snapshot after read');
        return {
            revision: second.revision, bytes: [...new Uint8Array(second.bytes)],
            pending: await queue.list(vault, entry.peer), present: await queue.has(entry),
            stored: await cache.values(fileRecords(file, 'revisions', vault).range('queue'))
        };
    }, expected.entry));
    expect(actual).toStrictEqual({
        revision: expected.revision, bytes: [0, 128, 255, 0, 42],
        pending: [expected.entry], present: true, stored: [expected.entry]
    });
});

test('two connections retain concurrent heads and deduplicate only identical ciphertext', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, snapshot, vault, file, fileRecords, allow, revisionGraph } = window.revisionTest;
        const a = await open(), b = await open();
        await a.save();
        const left = a.stores().snapshots, right = b.stores().snapshots;
        const parent = await snapshot();
        const parentId = parent.revision.revisionId;
        const child = await snapshot(parent.bytes.slice(0), [parentId]);
        const fork = await snapshot(undefined, [parentId]);
        const heads = [child.revision.revisionId, fork.revision.revisionId].sort();
        await Promise.all([left.putIfAbsent(child, allow), right.putIfAbsent(child, allow), right.putIfAbsent(fork, allow)]);
        const before = await revisionGraph(vault, await left.list(vault));
        await right.putIfAbsent(parent, allow);
        const after = await revisionGraph(vault, await left.list(vault));
        const records = fileRecords(file, 'revisions', vault);
        return {
            parentId, heads, missing: before.missing, pending: before.pending, initial: before.heads,
            restored: after.heads, remaining: after.pending, relation: after.compare(heads[0], heads[1]),
            count: after.revisions.length, payloads: (await a.keys(records.range('payload'))).length
        };
    });
    expect(result.missing).toEqual([result.parentId]);
    expect(result.pending).toEqual(result.heads);
    expect(result.initial).toEqual([]);
    expect(result.restored).toEqual(result.heads);
    expect(result.remaining).toEqual([]);
    expect(result.relation).toBe('fork');
    expect(result.count).toBe(3);
    expect(result.payloads).toBe(2);
});

test('only one insertion wins and stale grants or attempts cannot remove the winner', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, signer, nonce, vault, allow } = window.revisionTest;
        const a = await open(), b = await open();
        await a.save();
        const left = a.stores().queue, right = b.stores().queue;
        const peer = (await signer()).publicKey;
        const entry = { vaultId: vault, peer, revisionId: nonce(), grantId: nonce(), entryId: nonce() };
        await a.authorize([entry]);
        const other = { ...entry, entryId: nonce() };
        const won = await Promise.all([left.insert(entry, allow), right.insert(other, allow)]);
        const winner = won[0] ? entry : other;
        const stale = [won[0] ? other : entry, { ...winner, grantId: nonce() }];
        const mistakes = [];
        for (const row of stale) mistakes.push(await right.has(row), await right.remove(row, allow));
        const rows = await left.list(vault, peer);
        const removed = await Promise.all([left.remove(winner, allow), right.remove(winner, allow)]);
        return { won, winner, mistakes, rows, removed, remaining: await right.list(vault, peer) };
    });
    expect(result.won.sort()).toEqual([false, true]);
    expect(result.mistakes).toEqual([false, false, false, false]);
    expect(result.rows).toEqual([result.winner]);
    expect(result.removed.sort()).toEqual([false, true]);
    expect(result.remaining).toEqual([]);
});

test('queue visibility and cancellation are scoped to the vault and peer', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, signer, nonce, vault, file, allow, failure } = window.revisionTest;
        const cache = await open();
        await cache.save();
        const { queue } = cache.stores();
        const otherVault = nonce();
        const otherQueue = cache.stores(file, otherVault).queue;
        const first = { vaultId: vault, peer: (await signer()).publicKey, revisionId: nonce(),
            entryId: nonce(), grantId: nonce() };
        const second = { ...first, peer: (await signer()).publicKey };
        const third = { ...first, vaultId: otherVault };
        await cache.authorize([first, second, third]);
        const inserted = await Promise.all([
            queue.insert(first, allow), queue.insert(second, allow), otherQueue.insert(third, allow)
        ]);
        const refused = await failure(queue.remove(first, () => { throw Error('Grant expired'); }));
        const pending = await queue.list(vault, first.peer);
        const removed = await queue.remove(first, allow);
        return {
            first, second, third, inserted, refused, pending, removed,
            after: await queue.list(vault, first.peer), neighbor: await queue.list(vault, second.peer),
            other: await otherQueue.list(otherVault, third.peer)
        };
    });
    expect(result.inserted).toEqual([true, true, true]);
    expect(result.refused).toBe('Grant expired');
    expect(result.pending).toEqual([result.first]);
    expect(result.removed).toBe(true);
    expect(result.after).toEqual([]);
    expect(result.neighbor).toEqual([result.second]);
    expect(result.other).toEqual([result.third]);
});

test('lost, replayed and late receipts preserve pending work until a fresh commit is confirmed', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, snapshot, signer, nonce, vault, allow, revisionNode, revisionQueue, failure } = window.revisionTest;
        const cache = await open(), tab = await open();
        await cache.save();
        await cache.save('receiver');
        const { snapshots, queue } = cache.stores();
        const remote = cache.stores('receiver').snapshots;
        const data = await snapshot();
        const { deviceId, revisionId } = data.revision;
        await snapshots.putIfAbsent(data, allow);
        const receiver = await signer();
        const receiveGrant = nonce();
        const node = revisionNode(remote, receiver, vault, (_, peer, action) =>
            peer === deviceId && action === 'write' ? receiveGrant : undefined);
        const peer = receiver.publicKey;
        const grant = nonce();
        await cache.authorize([{ peer, vaultId: vault, grantId: grant }]);
        const sender = revisionQueue(queue, snapshots, deviceId, () => grant);
        const target = { vaultId: vault, peer, revisionId };
        const first = await sender.enqueue(target);
        if (!first) throw Error('Initial enqueue failed');
        const receipts: Awaited<ReturnType<typeof node.put>>[] = [];
        const lost = await failure(sender.retry(first, { peer, async put(id, value, guard) {
            guard();
            receipts.push(await node.put(deviceId, id, value));
            throw Error('Lost response');
        } }));
        const pending = await sender.pending(vault, peer);
        const replay = await failure(sender.retry(first, { peer, async put() { return receipts[0]; } }));
        const late = await sender.retry(first, { peer, async put(id, value, guard) {
            guard();
            const receipt = await node.put(deviceId, id, value);
            if (!await tab.stores().queue.remove(first, allow) || !await sender.enqueue(target)) {
                throw Error('Requeue failed');
            }
            return receipt;
        } });
        const [replacement] = await sender.pending(vault, peer);
        const upload = { peer, put: node.put.bind(node, deviceId) };
        const acknowledged = await sender.retry(replacement, upload);
        const duplicate = await sender.retry(replacement, upload);
        return {
            lost, pending, first, replay, late, replaced: replacement.entryId !== first.entryId, acknowledged, duplicate,
            remaining: await sender.pending(vault, peer), committed: await remote.list(vault), original: data.revision
        };
    });
    expect(result.lost).toBe('Lost response');
    expect(result.pending).toEqual([result.first]);
    expect(result.replay).toBe('unexpected receipt');
    expect(result.late).toBe(false);
    expect(result.replaced).toBe(true);
    expect(result.acknowledged).toBe(true);
    expect(result.duplicate).toBe(false);
    expect(result.remaining).toEqual([]);
    expect(result.committed).toEqual([result.original]);
});

test('vault, session and author checks prevent unauthorized reads and writes', async ({ page }) => {
    const errors = await page.evaluate(async () => {
        const { open, snapshot, signer, vault, file, allow, failure, nonce, revisionNode, fileRecords } = window.revisionTest;
        const cache = await open();
        await cache.save();
        const data = await snapshot();
        const other = nonce();
        const { snapshots, queue } = cache.stores();
        const peer = (await signer()).publicKey;
        const row = { vaultId: vault, revisionId: data.revision.revisionId, peer, grantId: nonce(), entryId: nonce() };
        const deny = () => { throw Error('Revoked'); };
        const locked = cache.stores(file, vault, deny);
        const node = revisionNode(snapshots, await signer(), vault, (_, key) => key === peer ? row.grantId : undefined);
        const failures = [
            await failure(node.put(peer, nonce(), data)),
            await failure(node.put(data.revision.deviceId, nonce(), data)),
            await failure(snapshots.putIfAbsent(data, deny)),
            await failure(queue.insert(row, deny)),
            await failure(cache.stores(file, other).snapshots.putIfAbsent(data, allow)),
            await failure(snapshots.read(other, row.revisionId)),
            await failure(queue.insert({ ...row, vaultId: other }, allow)),
            await failure(queue.insert({ ...row, grantId: '' }, allow)),
            await failure(queue.list(vault, 'invalid')),
            await failure(locked.snapshots.list(vault)),
            await failure(locked.queue.list(vault, peer))
        ];
        return { failures, written: await cache.keys(fileRecords(file).range()) };
    });
    expect(errors.failures).toEqual([
        'revision author', 'access denied', 'Revoked', 'Revoked', 'revision header',
        'wrong revision', 'queue target', 'queue entry', 'queue target', 'Revoked', 'Revoked'
    ]);
    expect(errors.written).toEqual([]);
});

test('revocation and abort after request success roll back the entire transaction', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, snapshot, signer, vault, file, nonce, allow, failure, fileRecords } = window.revisionTest;
        const cache = await open();
        await cache.save();
        const { snapshots, queue } = cache.stores();
        const data = await snapshot();
        const row = { vaultId: vault, peer: (await signer()).publicKey, revisionId: data.revision.revisionId,
            grantId: nonce(), entryId: nonce() };
        await cache.authorize([row]);
        const add = IDBObjectStore.prototype.add;
        let revoked = false, aborted = false;
        const guard = () => { if (revoked) throw Error('Revoked after write'); };
        let abort = false;
        IDBObjectStore.prototype.add = function (...args) {
            const request = add.apply(this, args);
            const tx = this.transaction;
            if (tx.db === cache.db) request.addEventListener('success', () => {
                if (abort) {
                    aborted = true;
                    tx.abort();
                } else {
                    revoked = true;
                }
            });
            return request;
        };
        try {
            const snapshotError = await failure(snapshots.putIfAbsent(data, guard));
            revoked = false;
            const queueError = await failure(queue.insert(row, guard));
            abort = true;
            const abortedError = await failure(snapshots.putIfAbsent(data, allow));
            return { snapshotError, queueError, abortedError, aborted, written: await cache.keys(fileRecords(file).range()) };
        } finally {
            IDBObjectStore.prototype.add = add;
        }
    });
    expect(result).toEqual({
        snapshotError: 'Revoked after write', queueError: 'Revoked after write',
        abortedError: 'AbortError', aborted: true, written: []
    });
});

test('a failed payload insert cannot commit metadata even if the database cancels error events', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, snapshot, file, vault, allow, failure, fileRecords } = window.revisionTest;
        const cache = await open();
        await cache.save();
        const { snapshots } = cache.stores();
        const data = await snapshot();
        const records = fileRecords(file, 'revisions', vault);
        const payload = records.key('payload', data.revision.contentHash);
        // A present undefined value reads like a missing key but rejects add().
        await cache.edit(store => store.add(undefined, payload));
        cache.db.onerror = event => event.preventDefault();
        const reason = await failure(snapshots.putIfAbsent(data, allow));
        return { reason, payload, keys: await cache.keys(records.range()), metadata: await snapshots.list(vault) };
    });
    expect(result.reason).toBe('ConstraintError');
    expect(result.keys).toEqual([result.payload]);
    expect(result.metadata).toEqual([]);
});

test('corrupt bytes, signatures and mismatched queue keys cannot pass as duplicates', async ({ page }) => {
    const errors = await page.evaluate(async () => {
        const { open, snapshot, signer, file, vault, nonce, allow, failure, fileRecords } = window.revisionTest;
        const cache = await open();
        await cache.save();
        const { snapshots, queue } = cache.stores();
        const data = await snapshot();
        const { revisionId, contentHash } = data.revision;
        const records = fileRecords(file, 'revisions', vault);
        const blob = records.key('payload', contentHash);
        const metadata = records.key('metadata', revisionId);
        const damaged = data.bytes.slice(0);
        new Uint8Array(damaged)[0] ^= 1;
        const rejected = [await failure(snapshots.putIfAbsent({ ...data, bytes: damaged }, allow))];
        await snapshots.putIfAbsent(data, allow);
        await cache.edit(store => store.put(damaged, blob));
        rejected.push(await failure(snapshots.read(vault, revisionId)), await failure(snapshots.putIfAbsent(data, allow)));
        await cache.edit(store => store.delete(blob));
        rejected.push(await failure(snapshots.putIfAbsent(data, allow)));
        const row = { vaultId: vault, peer: (await signer()).publicKey, revisionId, grantId: nonce(), entryId: nonce() };
        await cache.authorize([row]);
        await cache.edit(store => {
            store.put(data.bytes, blob);
            store.put({ ...data.revision, signature: '0'.repeat(128) }, metadata);
            store.put({ ...row, revisionId: nonce() }, records.key('queue', row.peer, revisionId));
        });
        rejected.push(await failure(snapshots.list(vault)), await failure(snapshots.putIfAbsent(data, allow)),
            await failure(queue.list(vault, row.peer)), await failure(queue.insert(row, allow)),
            await failure(queue.remove(row, allow)));
        return rejected;
    });
    expect(errors).toEqual([
        'snapshot digest', 'snapshot digest', 'inconsistent revision payload', 'missing revision payload',
        'signature', 'signature', 'wrong queue key', 'wrong queue key', 'wrong queue key'
    ]);
});

test('file removal is atomic, clears all vaults and cannot leave or recreate orphaned history', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, snapshot, signer, file, vault, nonce, allow, failure, fileRecords } = window.revisionTest;
        const cache = await open(), tab = await open();
        const neighbor = file + '-copy';
        await cache.save();
        await cache.save(neighbor);
        const data = await snapshot();
        const row = { vaultId: vault, peer: (await signer()).publicKey, revisionId: data.revision.revisionId,
            grantId: nonce(), entryId: nonce() };
        const other = nonce();
        const different = { ...row, vaultId: other };
        for (const id of [file, neighbor]) {
            await cache.authorize([row, different], id);
            const { snapshots, queue } = cache.stores(id);
            await snapshots.putIfAbsent(data, allow);
            await queue.insert(row, allow);
        }
        await cache.stores(file, other).queue.insert(different, allow);
        await cache.edit(store => store.put(true, ['device-sync-key']));
        const before = await cache.keys();
        const thrown = await failure(cache.remove(file, store => {
            store.delete(['device-sync', file]);
            throw Error('Hook failed');
        }));
        const afterThrow = await cache.keys();
        cache.db.onerror = event => event.preventDefault();
        const conflict = await failure(cache.remove(file, store => {
            store.delete(['device-sync', file]);
            store.add(true, neighbor);
        }));
        const afterConflict = await cache.keys();
        const aborted = await failure(cache.remove(file, store => {
            store.delete(['device-sync', file]).onsuccess = () => store.transaction.abort();
        }));
        const afterAbort = await cache.keys();
        const stale = tab.stores();
        const removing = cache.remove(file);
        const inserting = failure(stale.queue.insert(row, allow));
        await removing;
        const staleQueue = await inserting;
        const staleSnapshot = await failure(stale.snapshots.putIfAbsent(data, allow));
        const copy = tab.stores(neighbor);
        return {
            before, thrown, afterThrow, conflict, afterConflict, aborted, afterAbort, staleQueue, staleSnapshot,
            remaining: await tab.keys(), files: await tab.keys(fileRecords(file).range()),
            copy: (await copy.snapshots.read(vault, row.revisionId))?.revision,
            original: data.revision, queued: await copy.queue.has(row), neighbor
        };
    });
    expect(result.thrown).toBe('Hook failed');
    expect(result.afterThrow).toEqual(result.before);
    expect(result.conflict).toBe('ConstraintError');
    expect(result.afterConflict).toEqual(result.before);
    expect(result.aborted).toBe('AbortError');
    expect(result.afterAbort).toEqual(result.before);
    expect(result.staleQueue).toBe('file no longer stored');
    expect(result.staleSnapshot).toBe('file no longer stored');
    expect(result.files).toEqual([]);
    expect(result.remaining).toEqual([result.neighbor, ['device-sync', result.neighbor], ['device-sync-key'],
        ...result.before.filter(key => Array.isArray(key) && key[0] === 'file-data' && key[1] === result.neighbor)]);
    expect(result.copy).toEqual(result.original);
    expect(result.queued).toBe(true);
});

test('another tab cannot use a withdrawn grant to reclaim a queue slot or acknowledge its replacement', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, signer, nonce, file, vault, allow, failure, vaultStateKey, clearUploads } = window.revisionTest;
        const a = await open(), b = await open();
        await a.save();
        const left = a.stores().queue, right = b.stores().queue;
        const old = { vaultId: vault, peer: (await signer()).publicKey, revisionId: nonce(),
            grantId: nonce(), entryId: nonce() };
        const neighbor = { ...old, peer: (await signer()).publicKey, grantId: nonce() };
        const missing = await failure(left.insert(old, allow));
        await a.authorize([old, neighbor]);
        await left.insert(old, allow);
        await left.insert(neighbor, allow);
        const replacement = { ...old, grantId: nonce(), entryId: nonce() };
        // A concurrent write ordered before the stale tab's insert must win,
        // even if the stale tab's in-memory lease still reports success.
        const rotating = b.authorize([replacement, neighbor]);
        const stale = await failure(left.insert(old, allow));
        await rotating;
        const obsolete = await left.has(old);
        const inserted = await right.insert(replacement, allow);
        const late = await left.remove(old, allow);
        const active = await right.has(replacement);
        await b.edit(store => {
            const peer = { name: 'Phone', key: old.peer, scope: vault, grantId: replacement.grantId, secret: nonce() };
            clearUploads(store, file, peer);
            store.put({ peers: [{ ...peer, paused: true },
                { key: neighbor.peer, scope: vault, grantId: neighbor.grantId }] }, vaultStateKey(file));
        });
        return { missing, stale, obsolete, inserted, late, active,
            stopped: await failure(left.insert(replacement, allow)),
            remaining: await left.list(vault, old.peer), sibling: await left.has(neighbor) };
    });
    expect(result).toEqual({
        missing: 'stale grant', stale: 'stale grant', obsolete: false, inserted: true, late: false,
        active: true, stopped: 'stale grant', remaining: [], sibling: true
    });
});

test('conflict copies survive supersession, reload and unpair, independently of transferable history', async ({ page }) => {
    const expected = await page.evaluate(async () => {
        const { open, file, vault, nonce, hash, vaultStateKey } = window.revisionTest;
        const cache = await open();
        await cache.save();
        await cache.authorize([{ vaultId: vault, peer: nonce(), grantId: nonce() }]);
        const { copies } = cache.stores();
        const key = vaultStateKey(file);
        const [state] = await cache.values(IDBKeyRange.only(key));
        if (!state || typeof state !== 'object') throw Error('missing peer state');
        await cache.edit(store => store.put({ ...state, visibleTo: [nonce()] }, key));
        const here = Uint8Array.of(1).buffer;
        const local = { head: await hash(here), bytes: here };
        const heads = [local.head];
        for (const n of [2, 3, 4, 2]) {
            const bytes = Uint8Array.of(n).buffer;
            const head = await hash(bytes);
            heads.push(head);
            const writing = copies.stage(local, { head, bytes }, (state, copy) => {
                state.peers[0].pendingHead = copy.head;
                state.peers[0].pending = copy.bytes;
            });
            new Uint8Array(bytes).fill(0);
            await writing;
        }
        const [staged] = await cache.values(IDBKeyRange.only(key));
        if (!staged || typeof staged !== 'object' || 'visibleTo' in staged || 'copyGrants' in staged) {
            throw Error('legacy visibility');
        }
        await cache.edit(store => store.delete(key));
        cache.db.close();
        return [...new Set(heads)].sort();
    });
    await page.reload();
    const result = await page.evaluate(async () => {
        const { open, file, nonce, fileRecords } = window.revisionTest;
        const cache = await open();
        const { copies, snapshots } = cache.stores();
        const entries = await copies.list();
        const values: number[] = [];
        for (const copy of entries) values.push(new Uint8Array(await copies.read(copy))[0]);
        const other = await cache.stores(file, nonce()).copies.list();
        const history = await cache.keys(fileRecords(file, 'revisions').range());
        const signed = await snapshots.list(window.revisionTest.vault);
        await cache.remove(file);
        return { heads: entries.map(copy => copy.head).sort(), values: values.sort(), history, signed, other,
            after: await cache.keys(fileRecords(file).range()) };
    });
    expect(result).toEqual({ heads: expected, values: [1, 2, 3, 4], history: [], signed: [], other: [], after: [] });
});

test('a failed conflict write rolls back both copies and the pending review', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, file, vault, failure, hash, allow, nonce, vaultStateKey, fileRecords } = window.revisionTest;
        const cache = await open();
        await cache.save();
        await cache.authorize([{ vaultId: vault, peer: nonce(), grantId: nonce() }]);
        const { copies } = cache.stores();
        const here = Uint8Array.of(1).buffer, there = Uint8Array.of(2).buffer;
        const local = { head: await hash(here), bytes: here }, incoming = { head: await hash(there), bytes: there };
        const payload = fileRecords(file, 'conflicts', vault).key('payload', incoming.head);
        await cache.edit(store => store.add(undefined, payload));
        cache.db.onerror = event => event.preventDefault();
        const before = await cache.values(IDBKeyRange.only(vaultStateKey(file)));
        const failed = await failure(copies.stage(local, incoming, state => { state.peers[0].pendingHead = incoming.head; }));
        const after = await cache.values(IDBKeyRange.only(vaultStateKey(file)));
        const stale = await failure(copies.stage(incoming, local, allow));
        const corrupt = await failure(copies.stage(local, { ...incoming, head: nonce() }, allow));
        const records = await cache.keys(fileRecords(file).range());
        return { before, after, failed, stale, corrupt, records, payload };
    });
    expect(result.failed).toBe('ConstraintError');
    expect(result.stale).toBe('changed on disk');
    expect(result.corrupt).toBe('conflict digest');
    expect(result.after).toEqual(result.before);
    expect(result.records).toEqual([result.payload]);
});

test('historical downloads reject corrupt bytes and stale deletion cannot erase a replacement', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, file, vault, hash, nonce, failure, allow, fileRecords } = window.revisionTest;
        const cache = await open();
        await cache.save();
        await cache.authorize([{ vaultId: vault, peer: nonce(), grantId: nonce() }]);
        const { copies } = cache.stores();
        const here = Uint8Array.of(1).buffer, there = Uint8Array.of(2).buffer;
        const local = { head: await hash(here), bytes: here }, incoming = { head: await hash(there), bytes: there };
        await copies.stage(local, incoming, allow);
        const old = (await copies.list()).find(copy => copy.head === incoming.head)!;
        await copies.remove(old, allow);
        await copies.stage(local, incoming, allow);
        const stale = await failure(copies.remove(old, allow));
        const fresh = (await copies.list()).find(copy => copy.head === incoming.head)!;
        const denied = await failure(copies.remove(fresh, () => { throw Error('denied'); }));
        const payload = fileRecords(file, 'conflicts', vault).key('payload', incoming.head);
        await cache.edit(store => store.put(here, payload));
        const corrupt = await failure(copies.read(fresh));
        const duplicate = await failure(copies.stage(local, incoming, allow));
        return { stale, denied, corrupt, duplicate, count: (await copies.list()).length };
    });
    expect(result).toEqual({ stale: 'stale conflict copy', denied: 'denied', corrupt: 'conflict digest',
        duplicate: 'inconsistent conflict copy', count: 2 });
});
