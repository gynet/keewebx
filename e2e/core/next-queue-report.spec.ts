import { expect, test } from '@playwright/test';
import { loadStorage } from './revision-fixture';

test.beforeEach(async ({ page }) => loadStorage(page));

test('queued task counts come from persisted rows per file, vault and destination', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { pendingDestinations, savedReport, open, file, vault, signer, nonce, allow } = window.revisionTest;
        const cache = await open();
        await cache.save();
        const count = async () => (await savedReport(cache.db, file, vault)).queued;
        const absent = await count();
        const first = { peer: (await signer()).publicKey, vaultId: vault, grantId: nonce(), revisionId: nonce(), entryId: nonce() };
        const second = { ...first, peer: (await signer()).publicKey, grantId: nonce(), entryId: nonce() };
        const other = { ...first, vaultId: nonce(), grantId: nonce(), entryId: nonce() };
        await cache.authorizeStorage([first, second, other]);
        const empty = await count();
        const { queue } = cache.stores();
        await queue.insert(first, allow);
        await queue.insert({ ...first, entryId: nonce() }, allow);
        await queue.insert(second, allow);
        await queue.insert({ ...second, revisionId: nonce(), entryId: nonce() }, allow);
        await cache.stores(file, other.vaultId).queue.insert(other, allow);
        await cache.save('sibling');
        await cache.authorizeStorage([first], 'sibling');
        await cache.stores('sibling').queue.insert(first, allow);
        cache.db.close();
        const reopened = await open();
        const read = async () => (await savedReport(reopened.db, file, vault)).queued;
        const restored = await read();
        const pending = () => pendingDestinations(reopened.db, file, vault);
        const both = await pending();
        await reopened.stores().queue.remove(first, allow);
        const removed = await read();
        const one = await pending();
        await reopened.authorizeStorage([first, { ...second, grantId: nonce() }]);
        return { counts: { absent, empty, restored, removed, replaced: await read() },
            first: first.peer, second: second.peer, both, one, none: await pending() };
    });
    expect(result.counts).toEqual({ absent: undefined, empty: 0, restored: 3, removed: 2, replaced: 0 });
    expect(result.both).toEqual([result.first, result.second]);
    expect(result.one).toEqual([result.second]);
    expect(result.none).toEqual([]);
});

test('storage counts follow exact versions and destinations, independent of other pending work', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, file, vault, signer, nonce, allow, snapshot, revisionNode, savedReport, fileRecords } = window.revisionTest;
        const source = await open(), copy = await open('local-copy');
        const [first, second] = await Promise.all([signer(), signer()]);
        const destinations = [first, second].map(reader => ({
            peer: reader.publicKey, grantId: nonce(), vaultId: vault
        }));
        const current = await snapshot(Uint8Array.of(7).buffer);
        const { revisionId, deviceId, contentHash } = current.revision;
        const head = fileRecords(file, 'revisions', vault).key('local-head');
        await source.edit(store => {
            store.put(current.bytes, file);
            store.put(revisionId, head);
        });
        await copy.save();
        await source.authorizeStorage(destinations);
        const { queue, snapshots } = source.stores();
        await snapshots.putIfAbsent(current, allow);
        const read = async () => {
            const { storage, queued } = await savedReport(source.db, file, vault);
            return { storage, queued };
        };
        const none = await read();
        const [target, sibling] = destinations;
        const task = { ...target, entryId: nonce(), revisionId };
        await queue.insert(task, allow);
        await queue.insert({ ...target, entryId: nonce(), revisionId: nonce() }, allow);
        const node = revisionNode(copy.stores().snapshots, first, vault, () => target.grantId);
        const receipt = await node.put(deviceId, nonce(), current);
        await queue.acknowledge(task, receipt, allow);
        const partial = await read();
        // An edit with history paused changes the primary file but leaves the old head.
        await source.save();
        const replaced = await read();
        await source.edit(store => store.put(current.bytes, file));
        await source.authorizeStorage([sibling, { ...target, grantId: nonce() }]);
        const reselected = await read();
        source.db.close();
        copy.db.close();
        return { none, partial, replaced, reselected, contentHash };
    });
    const storage = { total: 2, confirmed: 0, contentHash: result.contentHash };
    expect(result.none).toEqual({ storage, queued: 0 });
    expect(result.partial).toEqual({ storage: { ...storage, confirmed: 1 }, queued: 1 });
    expect(result.replaced).toEqual({ storage: undefined, queued: 1 });
    expect(result.reselected).toEqual({ storage, queued: 0 });
});

test('a first copy has a saved version to check even without an editor receipt', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { savedReport, open, file, vault, vaultStateKey, nonce } = window.revisionTest;
        const cache = await open();
        try {
            await cache.edit(store => {
                store.put(Uint8Array.of(41).buffer, file);
                store.put({ peers: [], copyGrants: [{ key: nonce(), id: nonce() }] }, vaultStateKey(file));
            });
            const { bytes, storage, queued } = await savedReport(cache.db, file, vault);
            return { version: bytes && new Uint8Array(bytes)[0], storage, queued };
        } finally { cache.db.close(); }
    });
    expect(result).toEqual({ version: 41, storage: undefined, queued: undefined });
});

test('saved bytes and confirmation metadata never come from different commits', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { savedReport, open, file, vault, vaultStateKey } = window.revisionTest;
        const a = await open(), b = await open();
        const save = (value: number) => b.edit(store => {
            store.put(new Uint8Array([value]).buffer, file);
            store.put({ peers: [{ head: String(value) }] }, vaultStateKey(file));
        });
        await save(1);
        const read = async () => {
            const report = await savedReport(a.db, file, vault);
            return [report.record.peers[0].head, new Uint8Array(report.bytes!)[0]];
        };
        const before = read();
        await save(2);
        return [await before, await read()];
    });
    expect(result).toEqual([['1', 1], ['2', 2]]);
});

test('an inconsistent queue cannot be displayed as an empty one', async ({ page }) => {
    const message = await page.evaluate(async () => {
        const { savedReport, open, file, vault, fileRecords, signer, nonce, failure } = window.revisionTest;
        const cache = await open();
        await cache.save();
        const row = { peer: (await signer()).publicKey, vaultId: vault, grantId: nonce(), revisionId: nonce(), entryId: nonce() };
        await cache.authorizeStorage([row]);
        await cache.edit(store => store.put(row, fileRecords(file, 'revisions', vault, 'queue').key(row.peer, nonce())));
        return failure(savedReport(cache.db, file, vault));
    });
    expect(message).toBe('wrong queue key');
});

test('other tabs refresh after a durable change and ignore duplicate writes', async ({ page, context }) => {
    const other = await context.newPage();
    await loadStorage(other);
    const entry = await page.evaluate(async () => {
        const { open, vault, signer, nonce } = window.revisionTest;
        const cache = await open();
        await cache.save();
        const row = { peer: (await signer()).publicKey, vaultId: vault, grantId: nonce(), revisionId: nonce(), entryId: nonce() };
        await cache.authorizeStorage([row]);
        return row;
    });
    await other.evaluate(async () => {
        const { open, file, vault, watchReport, savedReport } = window.revisionTest;
        const cache = await open();
        const stop = watchReport(cache.db, file, async () => {
            const report = await savedReport(cache.db, file, vault);
            document.body.append(String(report.queued));
        });
        window.addEventListener('stop-watching', stop, { once: true });
    });
    await page.evaluate(async row => {
        const { open, allow } = window.revisionTest;
        const { queue } = (await open()).stores();
        await queue.insert(row, allow);
        await queue.insert(row, allow);
    }, entry);
    await expect(other.locator('body')).toHaveText('1');
    await page.evaluate(async row => {
        const { open, allow } = window.revisionTest;
        await (await open()).stores().queue.remove(row, allow);
    }, entry);
    await expect(other.locator('body')).toHaveText('10');
    await other.evaluate(() => {
        window.dispatchEvent(new Event('stop-watching'));
        window.dispatchEvent(new Event('pageshow'));
    });
    await expect(other.locator('body')).toHaveText('10');
});

test('only committed new versions refresh history without extra queue or report notifications', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, file, vault, snapshot, watchReport, fileRecords, allow, failure, signer, nonce } = window.revisionTest;
        const cache = await open();
        await cache.save();
        const peer = (await signer()).publicKey, grantId = nonce();
        await cache.authorizeStorage([{ peer, vaultId: vault, grantId }]);
        const { snapshots, queue } = cache.stores();
        const first = await snapshot(Uint8Array.of(1).buffer);
        const next = await snapshot(first.bytes, [first.revision.revisionId]);
        const interrupted = await snapshot(Uint8Array.of(2).buffer);
        // get() sees no bytes, but add() will hit this existing key after the
        // append has already registered its transaction completion listener.
        const records = fileRecords(file, 'revisions', vault);
        await cache.edit(store => store.add(undefined, records.key('payload', interrupted.revision.contentHash)));
        Object.defineProperty(window, 'BroadcastChannel', { value: undefined });
        let history = 0, reports = 0, wakes = 0;
        const stopHistory = watchReport(cache.db, file, () => { history++; }, 'history');
        const stopReport = watchReport(cache.db, file, () => { reports++; });
        const stopQueue = watchReport(cache.db, file, () => { wakes++; }, 'enqueue');
        // The next IndexedDB request runs after all synchronous local notifications.
        const status = async () => ({ versions: (await snapshots.list(vault)).length, history, reports, wakes });
        try {
            await snapshots.putIfAbsent(first, allow);
            const inserted = await status();
            await snapshots.putIfAbsent(first, allow);
            const duplicate = await status();
            await snapshots.putIfAbsent(next, allow);
            const shared = await status();
            const error = await failure(snapshots.putIfAbsent(interrupted, allow));
            const rolledBack = await status();
            // A queue writer owns its one enqueue notification even when it adds metadata.
            const staged = await snapshot(first.bytes, [next.revision.revisionId]);
            await queue.stage({ key: peer, scope: vault, grantId }, staged.revision.deviceId, staged, allow);
            const enqueued = await status();
            // Retiring a queued task changes the report, not the version index.
            const [row] = await queue.list(vault, peer);
            await queue.remove(row, allow);
            return { inserted, duplicate, shared, error, rolledBack, enqueued, retired: await status() };
        } finally {
            stopHistory();
            stopReport();
            stopQueue();
            cache.db.close();
        }
    });
    const first = { versions: 1, history: 1, reports: 0, wakes: 0 };
    const second = { versions: 2, history: 2, reports: 0, wakes: 0 };
    expect(result).toEqual({
        inserted: first, duplicate: first, shared: second, error: 'ConstraintError', rolledBack: second,
        enqueued: { versions: 3, history: 3, reports: 1, wakes: 1 },
        retired: { versions: 3, history: 3, reports: 2, wakes: 1 }
    });
});

for (const failure of ['subscription', 'commit'] as const) {
    test('local subscribers receive exactly one change when channel construction fails at ' + failure, async ({ page }) => {
        const result = await page.evaluate(async failure => {
            const { open, file, watchReport, notifyReportCommit } = window.revisionTest;
            const cache = await open();
            const Channel = window.BroadcastChannel;
            const active = new Set<BroadcastChannel>();
            let unavailable = failure === 'subscription';
            window.BroadcastChannel = class extends Channel {
                constructor(name: string) {
                    if (unavailable) throw Error('Channel unavailable');
                    super(name);
                    active.add(this);
                }
                override close() {
                    active.delete(this);
                    super.close();
                }
            };
            const counts = { first: 0, second: 0, queue: 0, history: 0 };
            const commit = (change: 'enqueue' | 'update' | 'history') => cache.edit(store => {
                store.put(change, file);
                notifyReportCommit(store, file, change);
            });
            const first = watchReport(cache.db, file, () => { counts.first++; });
            const second = watchReport(cache.db, file, () => { counts.second++; });
            const queue = watchReport(cache.db, file, () => { counts.queue++; }, 'enqueue');
            const history = watchReport(cache.db, file, () => { counts.history++; }, 'history');
            try {
                unavailable = failure === 'commit';
                await commit('enqueue');
                await cache.keys();
                const interrupted = { ...counts };
                first();
                first();
                unavailable = false;

                // An independent receiver observes the public string messages.
                // The final history message also fences the preceding update.
                const receiver = new Channel(JSON.stringify(['keewebx-queue-change', cache.db.name, file]));
                const messages: unknown[] = [];
                const received = new Promise<void>(resolve => {
                    receiver.onmessage = event => {
                        messages.push(event.data);
                        if (event.data === 'history') resolve();
                    };
                });
                await commit('update');
                await commit('history');
                await received;
                receiver.close();
                const resumed = { ...counts };
                second();
                queue();
                history();
                await commit('enqueue');
                await cache.keys();
                return { interrupted, resumed, stopped: counts, messages, openChannels: active.size };
            } finally {
                window.BroadcastChannel = Channel;
                cache.db.close();
            }
        }, failure);
        const resumed = { first: 1, second: 2, queue: 1, history: 1 };
        expect(result).toEqual({
            interrupted: { first: 1, second: 1, queue: 1, history: 0 },
            resumed, stopped: resumed, messages: ['update', 'history'], openChannels: 0
        });
    });
}

test('local changes and refocus invalidate the report when channels are unavailable', async ({ page }) => {
    const counts = await page.evaluate(async () => {
        const { open, file, vault, nonce, signer, allow, watchReport } = window.revisionTest;
        const cache = await open();
        await cache.save();
        const row = { peer: (await signer()).publicKey, vaultId: vault, grantId: nonce(), revisionId: nonce(), entryId: nonce() };
        await cache.authorizeStorage([row]);
        Object.defineProperty(window, 'BroadcastChannel', { value: undefined });
        let updates = 0;
        const stop = watchReport(cache.db, file, () => { updates++; });
        const { queue } = cache.stores();
        await queue.insert(row, allow);
        // A transaction promise can resolve before the other complete
        // listeners run. Observe after the next IndexedDB request.
        await queue.list(vault, row.peer);
        const inserted = updates;
        await queue.insert(row, allow);
        await queue.list(vault, row.peer);
        const duplicate = updates;
        window.dispatchEvent(new Event('focus'));
        const resumed = updates;
        stop();
        window.dispatchEvent(new Event('focus'));
        await queue.remove(row, allow);
        await queue.list(vault, row.peer);
        return { inserted, duplicate, resumed, stopped: updates };
    });
    expect(counts).toEqual({ inserted: 1, duplicate: 1, resumed: 2, stopped: 2 });
});

test('a committed file removal refreshes all local views once without waking the outbox', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { file, open, watchReport, notifyReportCommit } = window.revisionTest;
        const cache = await open();
        const counts = { report: 0, history: 0, review: 0, conflicts: 0, deliveries: 0, unrelated: 0 };
        const stop = [
            watchReport(cache.db, file, () => counts.report++),
            watchReport(cache.db, file, () => counts.history++, 'history'),
            watchReport(cache.db, file, () => counts.review++, 'review'),
            watchReport(cache.db, file, () => counts.conflicts++, 'conflicts'),
            watchReport(cache.db, file, () => counts.deliveries++, 'enqueue'),
            watchReport(cache.db, file + '-copy', () => counts.unrelated++)
        ];
        // The write promise can resolve before later 'complete' listeners.
        // A fresh read observes the end of the entire commit event.
        const observed = async () => {
            await cache.keys();
            return { ...counts };
        };
        try {
            await cache.save();
            const saved = await observed();
            // Even if the basic update is registered last, the single
            // combined notice must also wake the queue.
            await cache.edit(store => {
                notifyReportCommit(store, file, 'enqueue');
                notifyReportCommit(store, file, 'update');
                notifyReportCommit(store, file, 'history');
                notifyReportCommit(store, file, 'history');
            });
            const queued = await observed();
            const interrupted = await cache.remove(file, store => {
                store.get(file).onsuccess = () => store.transaction.abort();
            }).then(() => 'committed', error => error.name);
            const rolledBack = await observed();
            const retained = (await cache.keys(IDBKeyRange.only(file))).length;
            await cache.remove(file);
            return { saved, queued, interrupted, rolledBack, retained, removed: await observed() };
        } finally {
            for (const unsubscribe of stop) unsubscribe();
            cache.db.close();
        }
    });
    const saved = { report: 1, history: 0, review: 1, conflicts: 0, deliveries: 0, unrelated: 0 };
    const queued = { ...saved, report: 2, history: 1, review: 2, deliveries: 1 };
    expect(result).toEqual({
        saved, queued, interrupted: 'AbortError', rolledBack: queued, retained: 1,
        removed: { ...queued, report: 3, history: 2, review: 3, conflicts: 1 }
    });
});

test('a listener closing during a commit cannot drop the next change for another page', async ({ page }) => {
    const messages = await page.evaluate(async () => {
        const { open, file, watchReport, notifyReportCommit } = window.revisionTest;
        const cache = await open();
        const receiver = new BroadcastChannel(JSON.stringify(['keewebx-queue-change', cache.db.name, file]));
        const seen: string[] = [];
        const received = new Promise<void>(resolve => {
            receiver.onmessage = event => {
                seen.push(event.data);
                if (event.data === 'conflicts') resolve();
            };
        });
        const stop = watchReport(cache.db, file, () => stop());
        try {
            await cache.edit(store => {
                notifyReportCommit(store, file);
                notifyReportCommit(store, file, 'history');
            });
            // The next transaction fences all notices from the first commit.
            await cache.edit(store => notifyReportCommit(store, file, 'conflicts'));
            await received;
            return seen;
        } finally {
            stop();
            receiver.close();
            cache.db.close();
        }
    });
    expect(messages).toEqual(['update', 'history', 'conflicts']);
});
