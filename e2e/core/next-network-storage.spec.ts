import { expect, test } from '@playwright/test';
import type { NetworkState } from '../../shared/mesh/src';
import { loadStorage } from './revision-fixture';

test.beforeEach(async ({ page }) => loadStorage(page));

// The storage adapter treats signatures as opaque. The admission test below
// creates a real signed roster and catalog through the network API.
const state: NetworkState = {
    roster: {
        networkId: 'a'.repeat(64), adminKey: '04' + 'b'.repeat(128), version: 1, epoch: 1,
        previousDigest: null, members: [], signature: 'c'.repeat(128)
    },
    shares: [], removed: []
};

test('one writer per network generation without an open or saved vault', async ({ page }) => {
    const result = await page.evaluate(async state => {
        const { open, networkStorage, allow, nonce } = window.revisionTest;
        const a = await open(), b = await open();
        const id = state.roster.networkId;
        const left = networkStorage(a.db, id), right = networkStorage(b.db, id);
        const empty = await left.read();
        const first = await Promise.all([left.save(0, state, allow), right.save(0, state, allow)]);
        const before = await right.read();
        const second = await Promise.all([left.save(1, state, allow), right.save(1, state, allow)]);
        const stale = await right.save(0, state, allow);
        a.db.close();
        b.db.close();
        const cache = await open();
        const after = await networkStorage(cache.db, id).read();
        const unrelated = await networkStorage(cache.db, nonce()).read();
        return { empty, first, before, second, stale, after, unrelated, keys: await cache.keys() };
    }, state);
    expect(result.empty).toBeUndefined();
    expect(result.unrelated).toBeUndefined();
    expect(result.first.sort()).toEqual([false, true]);
    expect(result.before).toEqual({ generation: 1, state });
    expect(result.second.sort()).toEqual([false, true]);
    expect(result.stale).toBe(false);
    expect(result.after).toEqual({ generation: 2, state });
    expect(result.keys).toEqual([['device-sync-network', state.roster.networkId]]);
});

test('detached network writes roll back on a late guard failure and survive file cleanup', async ({ page }) => {
    const result = await page.evaluate(async state => {
        const { open, networkStorage, allow, failure, vaultStateKey } = window.revisionTest;
        const cache = await open();
        const id = state.roster.networkId, storage = networkStorage(cache.db, id);
        await cache.save(id);
        await cache.edit(store => store.put({ peers: [] }, vaultStateKey(id)));
        const input = { ...state, removed: new Array<string>(), label: 'must not persist' };
        const pending = storage.save(0, input, allow);
        input.removed.push('changed');
        await pending;
        let checks = 0;
        const error = await failure(storage.save(1, state, () => {
            if (++checks === 2) throw Error('locked');
        }));
        const peers = await cache.values(IDBKeyRange.only(vaultStateKey(id)));
        await cache.remove(id);
        return { error, peers, saved: await storage.read(), keys: await cache.keys() };
    }, state);
    expect(result).toEqual({
        error: 'locked', peers: [{ peers: [] }], saved: { generation: 1, state },
        keys: [['device-sync-network', state.roster.networkId]]
    });
});

test('invalid generations and foreign or corrupt rows never become a fresh network', async ({ page }) => {
    const result = await page.evaluate(async state => {
        const { open, networkStorage, allow, failure, nonce } = window.revisionTest;
        const cache = await open();
        const id = state.roster.networkId, storage = networkStorage(cache.db, id);
        const key = ['device-sync-network', id];
        const foreign = { ...state, roster: { ...state.roster, networkId: nonce() } };
        const wrong = await failure(storage.save(0, foreign, allow));
        const bad = [];
        for (const generation of [-1, 1.5, Number.MAX_SAFE_INTEGER]) {
            bad.push(await failure(storage.save(generation, state, allow)));
        }
        const invalid = [];
        for (const row of [undefined, { generation: 0, state }, { generation: 1, state: foreign }]) {
            await cache.edit(store => store.put(row, key));
            invalid.push(await failure(storage.read()), await failure(storage.save(0, state, allow)));
        }
        return { wrong, bad, invalid, foreign, rows: await cache.values(IDBKeyRange.only(key)) };
    }, state);
    expect(result.wrong).toBe('invalid network state');
    expect(result.bad).toEqual(Array(3).fill('invalid network generation'));
    expect(result.invalid).toEqual([...Array(4).fill('invalid network generation'), ...Array(2).fill('invalid network state')]);
    expect(result.rows).toEqual([{ generation: 1, state: result.foreign }]);
});

test('a local removal and staged deletion commit together, only once and within the same network', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { networkGroup, networkStorage, nonce, allow, failure } = window.revisionTest;
        const { network, cache, publish, admin, replica, sources, digest } = await networkGroup();
        const { share } = await publish(Uint8Array.of(1, 2).buffer);
        const id = share.originalOwner + '/' + share.shareId;
        const key = ['device-sync-network', share.networkId, 'initial', id];
        const other = ['device-sync-network', nonce(), 'initial', id];
        await cache.edit(store => {
            store.put('staged', key);
            store.put('unrelated', other);
        });
        const storage = networkStorage(cache.db, share.networkId);
        const saved = await storage.read();
        if (!saved) throw Error('missing network');
        const next = { ...saved.state, removed: [id] };
        const invalid = await failure(storage.save(saved.generation, { ...next, removed: [id + '/extra'] }, allow));
        const stale = await storage.save(saved.generation - 1, next, allow);
        let checks = 0;
        const error = await failure(storage.save(saved.generation, next, () => {
            if (++checks === 2) throw Error('locked');
        }));
        const read = () => cache.values(IDBKeyRange.only(key));
        const rolledBack = await read();
        await network.setRemoved(share, true);
        const removed = await read();
        await cache.edit(store => store.put('new copy', key));
        const repeated = await storage.save(network.generation, next, allow);
        const retained = await read();
        const reopened = await replica();
        await reopened.network.receive(sources[0], digest, await admin.stop(share));
        return {
            invalid, stale, error, rolledBack, removed, repeated, retained,
            afterStop: await read(), other: await cache.values(IDBKeyRange.only(other))
        };
    });
    expect(result).toEqual({
        invalid: 'invalid local removal', stale: false, error: 'locked', rolledBack: ['staged'], removed: [],
        repeated: true, retained: ['new copy'], afterStop: ['new copy'], other: ['unrelated']
    });
});

test('same-transaction admission rejects missing and stale catalog grants, even at the same roster epoch', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, file, fileTransaction, openNetwork, networkStorage, browserSnapshots,
            signer, snapshot, allow, nonce, vault, failure } = window.revisionTest;
        const a = await open(), b = await open();
        await a.save();
        const admin = await signer();
        const pin = { networkId: nonce(), adminKey: admin.publicKey };
        const storage = networkStorage(a.db, pin.networkId);
        const snapshots = (generation: number) =>
            browserSnapshots(a.db, file, vault, allow, storage.admit.bind(storage, generation));
        const missing = await failure(snapshots(0).list(vault));
        const network = await openNetwork(pin, admin, networkStorage(b.db, pin.networkId), allow, 'create');
        const data = await snapshot();
        const share = await network.publish(vault, data.revision.revisionId);
        const stale = snapshots(network.generation);
        const before = network.generation;
        await network.stop(share);
        const denied = await failure(stale.putIfAbsent(data, allow));
        const blocked = await failure(stale.list(vault));
        const rollback = await failure(fileTransaction(a.db, file, 'readwrite', allow, operation => {
            operation.store.put('uncommitted', file);
            storage.admit(before, operation, () => operation.finish(true));
        }));
        const [original] = await a.values(IDBKeyRange.only(file));
        const rows = await snapshots(network.generation).list(vault);
        return { missing, denied, blocked, rollback, original: original instanceof ArrayBuffer, count: rows.length,
            epoch: network.roster.list.epoch };
    });
    const stale = 'stale network generation';
    expect(result).toEqual({ missing: stale, denied: stale, blocked: stale, rollback: stale, original: true, count: 0, epoch: 1 });
});

test('a late session abort rolls back every roster in a batch, including the previous lists', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, signer, nonce, networkStorage, openNetwork, allow, proveNetworkMember, failure } = window.revisionTest;
        const owner = await signer(), member = await signer();
        const pin = { networkId: nonce(), adminKey: owner.publicKey };
        const db = await open('authority');
        const authority = await openNetwork(pin, owner, networkStorage(db.db, pin.networkId), allow, 'create');
        const base = await authority.changeMembers([...authority.roster.list.members, await proveNetworkMember(pin, member, 2)]);
        const cache = await open();
        const store = networkStorage(cache.db, pin.networkId);
        const session = new AbortController();
        const guarded = {
            ...store,
            save(...args: Parameters<typeof store.save>) {
                const [generation, state, current, history] = args;
                let writes = 0;
                return store.save(generation, state, () => {
                    // Abort in the put success callback while rollback is still possible.
                    if (history && ++writes === 2) session.abort();
                    current();
                }, history);
            }
        };
        const network = await openNetwork(pin, member, guarded, allow, { roster: base.list, digest: base.digest });
        const { list } = await authority.changeMembers([...base.list.members, await proveNetworkMember(pin, await signer(), 3)]);
        const latest = await authority.changeMembers(list.members);
        const update = await authority.rosterFor(member.publicKey, { epoch: 2, digest: base.digest });
        const before = await store.read();
        const error = await failure(network.catchUp(owner.publicKey, update, () => {
            if (session.signal.aborted) throw Error('session canceled');
        }));
        const after = await store.read();
        const original = network.roster.digest === base.digest && network.generation === 1;
        const digest = await network.catchUp(owner.publicKey, update);
        const saved = await store.read();
        return { error, original, unchanged: JSON.stringify(before) === JSON.stringify(after),
            correct: latest.digest === digest, generation: saved?.generation, previous: saved?.previous?.map(v => v.epoch) };
    });
    expect(result).toEqual({ error: 'session canceled', original: true, unchanged: true,
        correct: true, generation: 2, previous: [2, 3] });
});

test('a canceled recovery preserves the complete prior history until a fresh attestation commits', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, signer, nonce, networkStorage, openNetwork, allow, proveNetworkMember, failure } = window.revisionTest;
        const admin = await signer(), guest = await signer();
        const pin = { networkId: nonce(), adminKey: admin.publicKey };
        const issuer = await open('authority'), cache = await open();
        try {
            const source = await openNetwork(pin, admin, networkStorage(issuer.db, pin.networkId), allow, 'create');
            const base = await source.changeMembers([...source.roster.list.members, await proveNetworkMember(pin, guest, 2)]);
            const db = networkStorage(cache.db, pin.networkId);
            let canceled = false;
            const target = await openNetwork(pin, guest, {
                ...db,
                save(generation, state, guard, change) {
                    let writes = 0;
                    return db.save(generation, state, () => {
                        if (change?.kind === 'recover' && ++writes === 2) canceled = true;
                        guard();
                    }, change);
                }
            }, allow, { roster: base.list, digest: base.digest });
            await target.acceptRoster((await source.changeMembers(base.list.members)).list);
            const share = await target.publish(nonce(), nonce());
            await target.setRemoved(share, true);
            for (let i = 0; i < 17; i++) await source.changeMembers(base.list.members);
            const before = await db.read();
            const pending = target.beginRecovery(pin.adminKey, () => {
                if (canceled) throw Error('canceled');
            });
            const reply = await source.recoveryFor(guest.publicKey, pending.request, allow);
            const error = await failure(pending.install(reply));
            const after = await db.read();
            const resumed = await openNetwork(pin, guest, db, allow);
            const attempt = resumed.beginRecovery(pin.adminKey, allow);
            await attempt.install(await source.recoveryFor(guest.publicKey, attempt.request, allow));
            const installed = await db.read();
            return { error, unchanged: JSON.stringify(before) === JSON.stringify(after),
                oldLists: after?.previous?.length, recovered: resumed.roster.digest === source.roster.digest,
                noHistory: !installed?.previous && !installed?.checkpoints,
                removed: installed?.state.removed.length, visible: resumed.shares.length };
        } finally { issuer.db.close(); cache.db.close(); }
    });
    expect(result).toEqual({
        error: 'canceled', unchanged: true, oldLists: 1, recovered: true, noHistory: true, removed: 1, visible: 0
    });
});
