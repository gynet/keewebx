import { expect, test } from 'bun:test';
import { generateIdentity, hash, identity, nonce, type Identity } from '@keewebx/crypto';
import {
    expectRevisionReceipt, revisionGraph, revisionNode, signRevision, verifyRevision,
    type RevisionAccess, type RevisionSnapshot, type RevisionStore, type VaultRevision
} from '../src/revision';

const vaultId = nonce();
const device = () => generateIdentity().then(identity);
const bytes = (n: number) => Uint8Array.of(0, n, 255).buffer;

async function snapshot(author: Identity, n: number, parents: string[] = [], timestamp = 123): Promise<RevisionSnapshot> {
    const data = bytes(n);
    return { revision: await signRevision(author, { vaultId, parents, timestamp }, data), bytes: data };
}

// A fresh node can reopen the same storage. No graph or receipt cache survives a restart.
async function setup() {
    const [alice, bob, storage] = await Promise.all([device(), device(), device()]);
    const writers = new Map([[alice.publicKey, nonce()], [bob.publicKey, nonce()]]);
    const storageRead = nonce();
    const grant: RevisionAccess = (vault, peer, action) => {
        if (vault !== vaultId) return undefined;
        if (peer === storage.publicKey && action === 'read') return storageRead;
        return writers.get(peer);
    };
    function regrant(peer: string) {
        writers.delete(peer);
        writers.set(peer, nonce());
    }
    const records = new Map<string, RevisionSnapshot>();
    let commits = 0;
    const store: RevisionStore = {
        async putIfAbsent(value, guard) {
            const id = value.revision.revisionId;
            if (records.has(id)) return;
            guard();
            records.set(id, value);
            commits++;
        },
        async read(_, id) { return records.get(id); },
        async list() { return [...records.values()].map(r => r.revision); }
    };
    const open = () => revisionNode(store, storage, vaultId, grant);
    return { alice, bob, storage, writers, grant, regrant, store, records, open, node: open(), commits: () => commits };
}

test('canonical signed metadata binds the ordered set of parents and exact ciphertext', async () => {
    const author = await device();
    const parents = [nonce(), nonce()].sort();
    const { revision, bytes: data } = await snapshot(author, 1, [...parents].reverse());
    expect(revision.parents).toEqual(parents);
    expect(revision.contentHash).toBe(await hash(data));
    const canonical = new TextEncoder().encode(JSON.stringify([
        'kwx/revision/1', vaultId, parents, revision.contentHash, author.publicKey, 123
    ]));
    expect(revision.revisionId).toBe(await hash(canonical.buffer));
    expect((await snapshot(author, 1, parents)).revision.revisionId).toBe(revision.revisionId);
    expect(await verifyRevision(vaultId, JSON.parse(JSON.stringify(revision)))).toEqual(revision);
    await expect(verifyRevision(nonce(), revision)).rejects.toThrow();
    for (const change of [
        { version: 2 }, { timestamp: 124 }, { timestamp: -1 }, { timestamp: 1.5 }, { deviceId: (await device()).publicKey },
        { contentHash: nonce() }, { revisionId: nonce() }, { signature: '0'.repeat(128) },
        { parents: [...parents].reverse() }, { parents: [parents[0], parents[0]] }, { parents: [] }
    ]) {
        await expect(verifyRevision(vaultId, { ...revision, ...change } as VaultRevision)).rejects.toThrow();
    }
    await expect(snapshot(author, 1, ['bad'])).rejects.toThrow();
    await expect(snapshot(author, 1, [parents[0], parents[0]])).rejects.toThrow();
    await expect(signRevision(author, { vaultId, parents, timestamp: 1 }, new ArrayBuffer(0))).rejects.toThrow();
});

test('an offline fork survives equal clocks, unrelated roots and replay after a multi-parent merge', async () => {
    const { alice, bob, node, open, commits } = await setup();
    const base = await snapshot(alice, 1);
    const root = base.revision.revisionId;
    const left = await snapshot(alice, 2, [root]);
    const right = await snapshot(bob, 3, [root]);
    const other = await snapshot(bob, 4);
    const a = left.revision.revisionId, b = right.revision.revisionId, c = other.revision.revisionId;
    await node.put(alice.publicKey, nonce(), base);
    await Promise.all([left, right, other].map(s => node.put(s.revision.deviceId, nonce(), s)));
    const fork = await open().history(bob.publicKey);
    expect(fork.heads).toEqual([a, b, c].sort());
    expect(fork.compare(a, a)).toBe('same');
    expect(fork.compare(root, a)).toBe('ancestor');
    expect(fork.compare(b, root)).toBe('descendant');
    expect(fork.compare(a, b)).toBe('fork');
    expect(fork.compare(b, c)).toBe('fork');

    const merge = await snapshot(alice, 5, [a, b], 1);
    await node.put(alice.publicKey, nonce(), merge);
    await node.put(bob.publicKey, nonce(), right);
    const merged = await node.history(alice.publicKey);
    expect(merged.heads).toEqual([merge.revision.revisionId, c].sort());
    expect(merged.compare(root, merge.revision.revisionId)).toBe('ancestor');
    expect(fork.heads).toEqual([a, b, c].sort());
    expect(commits()).toBe(5);
    expect((await node.read(bob.publicKey, a)).bytes).toEqual(left.bytes);
});

test('out-of-order merges wait for all parents without hiding complete branches', async () => {
    const { alice, node, open } = await setup();
    const key = alice.publicKey;
    const a = await snapshot(alice, 1), b = await snapshot(alice, 2);
    const merge = await snapshot(alice, 3, [a.revision.revisionId, b.revision.revisionId]);
    const tip = await snapshot(alice, 4, [merge.revision.revisionId]);
    for (const s of [tip, merge, a]) await node.put(key, nonce(), s);
    const before = await open().history(key);
    expect(before.heads).toEqual([a.revision.revisionId]);
    expect(before.pending).toEqual([merge.revision.revisionId, tip.revision.revisionId].sort());
    expect(before.missing).toEqual([b.revision.revisionId]);
    expect(before.compare(a.revision.revisionId, tip.revision.revisionId)).toBe('missing');
    await node.put(key, nonce(), b);
    const after = await open().history(key);
    expect(after.missing).toEqual([]);
    expect(after.pending).toEqual([]);
    expect(after.heads).toEqual([tip.revision.revisionId]);
    expect(after.compare(b.revision.revisionId, tip.revision.revisionId)).toBe('ancestor');
    const replay = await revisionGraph(vaultId, [...after.revisions, b.revision]);
    expect(replay.revisions).toHaveLength(4);
});

test('grants bind the authenticated uploader, author and vault, including after revocation', async () => {
    const { alice, bob, writers, storage, node, open, commits } = await setup();
    const key = alice.publicKey;
    const data = await snapshot(alice, 1);
    await expect(node.put(bob.publicKey, nonce(), data)).rejects.toThrow('author');
    await expect(node.put(storage.publicKey, nonce(), await snapshot(storage, 1))).rejects.toThrow('access');
    const foreign = await signRevision(alice, { vaultId: nonce(), parents: [], timestamp: 1 }, data.bytes);
    await expect(node.put(key, nonce(), { ...data, revision: foreign })).rejects.toThrow();
    const impostor = await snapshot(bob, 1);
    const forged = { ...data.revision, signature: impostor.revision.signature };
    await expect(node.put(key, nonce(), { ...data, revision: forged })).rejects.toThrow('signature');
    expect(commits()).toBe(0);
    await node.put(key, nonce(), data);
    expect(await node.read(storage.publicKey, data.revision.revisionId)).toEqual(data);
    expect((await node.history(storage.publicKey)).heads).toEqual([data.revision.revisionId]);
    writers.delete(key);
    const restarted = open();
    await expect(restarted.put(key, nonce(), data)).rejects.toThrow('access');
    await expect(restarted.read(key, data.revision.revisionId)).rejects.toThrow('access');
    await expect(restarted.history(key)).rejects.toThrow('access');
    expect((await restarted.read(bob.publicKey, data.revision.revisionId)).bytes).toEqual(data.bytes);
    expect(commits()).toBe(1);
});

test('revocation during asynchronous storage blocks commit and disclosure', async () => {
    const { alice, node, store, writers, commits } = await setup();
    const key = alice.publicKey;
    const data = await snapshot(alice, 1);
    const insert = store.putIfAbsent;
    store.putIfAbsent = async (value, guard) => {
        writers.delete(key);
        await insert(value, guard);
    };
    await expect(node.put(key, nonce(), data)).rejects.toThrow('access');
    expect(commits()).toBe(0);
    writers.set(key, nonce());
    store.putIfAbsent = insert;
    await node.put(key, nonce(), data);
    const read = store.read;
    store.read = async (vault, id) => { writers.delete(key); return read(vault, id); };
    await expect(node.read(key, data.revision.revisionId)).rejects.toThrow('access');
});

test('a missing or malformed grant denies every operation before storage access', async () => {
    const { alice, storage } = await setup();
    const key = alice.publicKey;
    const data = await snapshot(alice, 1);
    const unexpected = async (): Promise<never> => { throw Error('unexpected storage access'); };
    const store = { putIfAbsent: unexpected, read: unexpected, list: unexpected };
    for (const invalid of [undefined, '', 'a'.repeat(63), 'A'.repeat(64), 'g'.repeat(64), 'a'.repeat(65)]) {
        const node = revisionNode(store, storage, vaultId, () => invalid);
        await expect(node.put(key, nonce(), data)).rejects.toThrow('access denied');
        await expect(node.stored(key, nonce(), data.revision)).rejects.toThrow('access denied');
        await expect(node.read(key, data.revision.revisionId)).rejects.toThrow('access denied');
        await expect(node.history(key)).rejects.toThrow('access denied');
    }
});

test('a new grant cannot resume an upload during verification or disclose a pending read or history', async () => {
    const { alice, node, regrant, commits } = await setup();
    const key = alice.publicKey;
    const data = await snapshot(alice, 1);
    const id = data.revision.revisionId;
    const upload = node.put(key, nonce(), data);
    regrant(key);
    await expect(upload).rejects.toThrow('access denied');
    expect(commits()).toBe(0);

    await node.put(key, nonce(), data);
    const pending = Promise.allSettled([node.read(key, id), node.history(key)]);
    // Let both in-memory reads resolve and start asynchronous signature checks.
    await Promise.resolve();
    regrant(key);
    for (const result of await pending) {
        expect(result).toEqual({ status: 'rejected', reason: Error('access denied') });
    }
    expect(await node.read(key, id)).toEqual(data);
    expect((await node.history(key)).heads).toEqual([id]);
});

const receiptStages = ['commit', 'readback', 'signing'] as const;
for (const [index, stage] of receiptStages.entries()) {
    test(`regrant during ${stage} preserves the committed revision but withholds the old receipt`, async () => {
        const { alice, storage, store, node, grant, regrant, commits } = await setup();
        const key = alice.publicKey;
        const data = await snapshot(alice, 1);
        const attempt = () => expectRevisionReceipt(storage.publicKey, data.revision);
        const reached: string[] = [];
        function complete(step: typeof receiptStages[number]) {
            reached.push(step);
            if (stage === step) regrant(key);
        }
        const receiver = revisionNode({
            ...store,
            async putIfAbsent(value, guard) {
                await store.putIfAbsent(value, guard);
                complete('commit');
            },
            async read(vault, id) {
                const saved = await store.read(vault, id);
                complete('readback');
                return saved;
            }
        }, {
            publicKey: storage.publicKey,
            async sign(message) {
                const signature = await storage.sign(message);
                complete('signing');
                return signature;
            }
        }, vaultId, grant);

        await expect(receiver.put(key, attempt().requestId, data)).rejects.toThrow('access denied');
        expect(reached).toEqual(receiptStages.slice(0, index + 1));
        if (stage !== 'commit') {
            reached.length = 0;
            await expect(receiver.stored(key, attempt().requestId, data.revision)).rejects.toThrow('access denied');
            expect(reached).toEqual(receiptStages.slice(1, index + 1));
        }
        expect(commits()).toBe(1);
        const retry = attempt();
        expect(await retry.accept(await node.put(key, retry.requestId, data))).toBe(true);
        expect(commits()).toBe(1);
    });
}

test('receipt recovery authenticates the author, vault and write grant before any lookup', async () => {
    const { alice, bob, storage, node, store, regrant, writers } = await setup();
    const key = alice.publicKey;
    const { revision, bytes } = await snapshot(alice, 1);
    const foreign = await signRevision(alice, { ...revision, vaultId: nonce() }, bytes);
    const signedByBob = await snapshot(bob, 1);
    const forged = { ...revision, signature: signedByBob.revision.signature };
    const readOnly = await snapshot(storage, 1);
    store.read = async () => { throw Error('unexpected lookup'); };
    await expect(node.stored(key, 'invalid', revision)).rejects.toThrow('request id');
    await expect(node.stored(bob.publicKey, nonce(), revision)).rejects.toThrow('revision author');
    await expect(node.stored(key, nonce(), foreign)).rejects.toThrow('revision header');
    await expect(node.stored(key, nonce(), forged)).rejects.toThrow('signature');
    await expect(node.stored(storage.publicKey, nonce(), readOnly.revision)).rejects.toThrow('access denied');
    const pending = node.stored(key, nonce(), revision);
    regrant(key);
    await expect(pending).rejects.toThrow('access denied');

    // Even a negative answer is restricted to the original grant.
    store.read = async () => { writers.delete(key); return undefined; };
    await expect(node.stored(key, nonce(), revision)).rejects.toThrow('access denied');
});

test('signed metadata recovers only the exact stored revision, with a fresh receipt and no writes', async () => {
    const { alice, storage, node, open, store, commits } = await setup();
    const key = alice.publicKey;
    const data = await snapshot(alice, 1);
    const attempt = () => expectRevisionReceipt(storage.publicKey, data.revision);
    const lost = await node.put(key, attempt().requestId, data);
    store.putIfAbsent = async () => { throw Error('unexpected write'); };
    store.list = async () => { throw Error('unexpected history lookup'); };
    const restarted = open();
    const next = await snapshot(alice, 1, [data.revision.revisionId]);
    expect(next.revision.contentHash).toBe(data.revision.contentHash);
    expect(await restarted.stored(key, nonce(), next.revision)).toBeUndefined();
    await expect(restarted.read(key, next.revision.revisionId)).rejects.toThrow('missing revision');

    const challenge = attempt();
    const signedAgain = await signRevision(alice, data.revision, data.bytes);
    const receipt = await restarted.stored(key, challenge.requestId, signedAgain);
    if (!receipt) throw Error('missing receipt');
    expect(Object.keys(receipt).sort()).toEqual(['requestId', 'revisionId', 'signature']);
    await expect(challenge.accept(lost)).rejects.toThrow('unexpected receipt');
    await expect(challenge.accept({ ...lost, requestId: challenge.requestId })).rejects.toThrow('signature');
    expect(await challenge.accept(receipt)).toBe(true);
    expect(await challenge.accept(receipt)).toBe(false);
    expect(commits()).toBe(1);
});

test('copies isolate queued uploads and retrieved snapshots from caller mutations', async () => {
    const { alice, node } = await setup();
    const key = alice.publicKey;
    const data = await snapshot(alice, 7, [nonce()]);
    const input = JSON.parse(JSON.stringify(data.revision));
    const upload = node.put(key, nonce(), { revision: input, bytes: data.bytes });
    input.parents.length = 0;
    new Uint8Array(data.bytes).fill(0);
    await upload;
    const first = await node.read(key, data.revision.revisionId);
    expect(first.revision).toEqual(data.revision);
    expect(Object.isFrozen(first.revision.parents)).toBe(true);
    new Uint8Array(first.bytes).fill(0);
    expect((await node.read(key, data.revision.revisionId)).bytes).toEqual(bytes(7));
});

test('corruption before upload or during persistence cannot produce a receipt or overwrite history', async () => {
    const { alice, node, records, store, open, commits } = await setup();
    const key = alice.publicKey;
    const good = await snapshot(alice, 1);
    const id = good.revision.revisionId;
    const bad = { ...good, bytes: bytes(2) };
    await expect(node.put(key, nonce(), bad)).rejects.toThrow('digest');
    expect(commits()).toBe(0);
    const insert = store.putIfAbsent;
    store.putIfAbsent = (_, guard) => insert(bad, guard);
    await expect(node.put(key, nonce(), good)).rejects.toThrow('digest');
    store.putIfAbsent = insert;
    await expect(open().read(key, id)).rejects.toThrow('digest');
    await expect(open().put(key, nonce(), good)).rejects.toThrow('digest');
    await expect(open().stored(key, nonce(), good.revision)).rejects.toThrow('digest');
    expect(commits()).toBe(1);
    records.set(id, { ...good, revision: { ...good.revision, signature: '0'.repeat(128) } });
    await expect(open().stored(key, nonce(), good.revision)).rejects.toThrow('signature');
    records.set(id, { ...good, revision: { ...good.revision, timestamp: 99 } });
    await expect(open().history(key)).rejects.toThrow('revision id');
    await expect(open().read(key, id)).rejects.toThrow('revision id');
    await expect(open().stored(key, nonce(), good.revision)).rejects.toThrow('revision id');
});

test('failed, missing and misdirected writes never acknowledge the requested revision', async () => {
    const { alice, node, store, open } = await setup();
    const key = alice.publicKey;
    const previous = await snapshot(alice, 1);
    await node.put(key, nonce(), previous);
    const next = await snapshot(alice, 2, [previous.revision.revisionId]);
    store.putIfAbsent = async () => { throw Error('interrupted'); };
    await expect(node.put(key, nonce(), next)).rejects.toThrow('interrupted');
    store.putIfAbsent = async () => {};
    await expect(open().put(key, nonce(), next)).rejects.toThrow('missing revision');
    store.read = async () => previous;
    await expect(open().put(key, nonce(), next)).rejects.toThrow('wrong revision');
    await expect(open().stored(key, nonce(), next.revision)).rejects.toThrow('wrong revision');
    expect((await open().history(key)).heads).toEqual([previous.revision.revisionId]);
});

test('lost receipts and concurrent retries after restart commit once and confirm only the current request', async () => {
    const { alice, storage, node, open, commits } = await setup();
    const key = alice.publicKey;
    const data = await snapshot(alice, 1);
    const attempt = () => expectRevisionReceipt(storage.publicKey, data.revision);
    const dropped = await node.put(key, attempt().requestId, data);
    const current = attempt();
    const restarted = open();
    const retry = () => restarted.put(key, current.requestId, data);
    const [receipt, duplicate] = await Promise.all([retry(), retry()]);
    expect(commits()).toBe(1);
    await expect(current.accept(dropped)).rejects.toThrow('unexpected');
    await expect(current.accept({ ...dropped, requestId: current.requestId })).rejects.toThrow('signature');
    await expect(current.accept({ ...receipt, revisionId: nonce() })).rejects.toThrow('unexpected');
    const confirmations = await Promise.all([current.accept(receipt), current.accept(duplicate)]);
    expect(confirmations.sort()).toEqual([false, true]);
    expect(await current.accept(receipt)).toBe(false);
    const wrongKey = expectRevisionReceipt(alice.publicKey, data.revision);
    await expect(wrongKey.accept(await restarted.put(key, wrongKey.requestId, data))).rejects.toThrow('signature');
});

test('a local revision must be present and complete before an advance can be proposed', async () => {
    const { alice, bob, node, open } = await setup();
    const local = await snapshot(alice, 1, [], 999);
    const localId = local.revision.revisionId;
    const intermediate = await snapshot(bob, 2, [localId], 1);
    const next = await snapshot(bob, 3, [intermediate.revision.revisionId], 0);
    await node.put(alice.publicKey, nonce(), local);
    await node.put(bob.publicKey, nonce(), next);
    const incomplete = await open().history(alice.publicKey);
    expect(incomplete.plan(nonce())).toEqual({ kind: 'review', reason: 'unknown-local' });
    expect(incomplete.plan(localId)).toEqual({ kind: 'wait', missing: [intermediate.revision.revisionId] });
    expect(incomplete.plan(next.revision.revisionId).kind).toBe('wait');
    expect(incomplete.mergeTargets(localId)).toEqual([]);
    expect(incomplete.advanceTargets(localId)).toEqual([]);
    await node.put(bob.publicKey, nonce(), intermediate);
    const graph = await open().history(alice.publicKey);
    expect(graph.plan(localId)).toEqual({ kind: 'advance', target: next.revision.revisionId });
    expect(graph.advanceTargets(localId)).toEqual([next.revision.revisionId]);
    expect(graph.plan(next.revision.revisionId)).toEqual({ kind: 'current' });
    expect(incomplete.plan(localId).kind).toBe('wait');
});

test('offline branches select the nearest common ancestor and retain every head, independent of order', async () => {
    const { alice, bob } = await setup();
    const root = (await snapshot(alice, 1)).revision;
    const base = (await snapshot(bob, 2, [root.revisionId])).revision;
    const left = (await snapshot(alice, 3, [base.revisionId])).revision;
    const tip = (await snapshot(alice, 4, [left.revisionId])).revision;
    const right = (await snapshot(bob, 5, [base.revisionId])).revision;
    const third = (await snapshot(bob, 6, [base.revisionId])).revision;
    const parents = [tip.revisionId, right.revisionId, third.revisionId].sort();
    const input = [tip, root, left, third, base, right, right];
    for (const order of [input, [...input].reverse()]) {
        const graph = await revisionGraph(vaultId, order);
        expect(graph.plan(tip.revisionId)).toEqual({ kind: 'merge', base: base.revisionId, parents });
        expect(Object.isFrozen(graph.heads)).toBe(true);
    }
    const merged = (await snapshot(alice, 7, parents)).revision;
    const after = await revisionGraph(vaultId, [...input, merged]);
    expect(after.plan(merged.revisionId).kind).toBe('current');
    expect(after.plan(right.revisionId)).toEqual({ kind: 'advance', target: merged.revisionId });
});

test('explicit branch review uses the nearest base of each pair and preserves the other heads', async () => {
    const author = await device();
    const root = (await snapshot(author, 1)).revision;
    const closer = (await snapshot(author, 2, [root.revisionId])).revision;
    const local = (await snapshot(author, 3, [closer.revisionId])).revision;
    const sibling = (await snapshot(author, 4, [closer.revisionId])).revision;
    const cousin = (await snapshot(author, 5, [root.revisionId])).revision;
    const unrelated = (await snapshot(author, 6)).revision;
    const rows = [sibling, local, root, closer, cousin, unrelated];
    const options = [
        { target: sibling.revisionId, base: closer.revisionId },
        { target: cousin.revisionId, base: root.revisionId }
    ].sort((a, b) => a.target < b.target ? -1 : 1);
    for (const order of [rows, [...rows].reverse()]) {
        const graph = await revisionGraph(vaultId, order);
        expect(graph.mergeTargets(local.revisionId)).toEqual(options);
        expect(graph.mergeTargets(closer.revisionId)).toEqual([]);
        expect(graph.advanceTargets(closer.revisionId)).toEqual([local.revisionId, sibling.revisionId].sort());
        expect(graph.advanceTargets(root.revisionId)).toEqual([local, sibling, cousin].map(row => row.revisionId).sort());
        expect(graph.advanceTargets(local.revisionId)).toEqual([]);
        expect(graph.advanceTargets(nonce())).toEqual([]);
        expect(graph.mergeTargets(unrelated.revisionId)).toEqual([]);
        expect(graph.mergeTargets(nonce())).toEqual([]);
        expect(graph.heads).toEqual([local, sibling, cousin, unrelated].map(row => row.revisionId).sort());
        expect(graph.plan(local.revisionId)).toEqual({ kind: 'review', reason: 'unrelated' });
    }
    const incomplete = await revisionGraph(vaultId, [...rows, (await snapshot(author, 7, [nonce()])).revision]);
    expect(incomplete.mergeTargets(local.revisionId)).toEqual([]);
    expect(incomplete.advanceTargets(closer.revisionId)).toEqual([]);
});

test('independent roots and concurrent merges never choose an arbitrary common base', async () => {
    const { alice, bob } = await setup();
    const root = (await snapshot(alice, 1)).revision;
    const fork = (await snapshot(bob, 1)).revision;
    const unrelated = await revisionGraph(vaultId, [root, fork]);
    expect(unrelated.plan(root.revisionId)).toEqual({ kind: 'review', reason: 'unrelated' });
    const left = (await snapshot(alice, 2, [root.revisionId])).revision;
    const right = (await snapshot(bob, 3, [root.revisionId])).revision;
    const parents = [left.revisionId, right.revisionId];
    const one = (await snapshot(alice, 4, parents)).revision;
    const two = (await snapshot(bob, 5, parents, 999)).revision;
    const graph = await revisionGraph(vaultId, [left, root, one, two, right]);
    expect(graph.plan(one.revisionId)).toEqual({ kind: 'review', reason: 'ambiguous-base' });
    expect(graph.mergeTargets(one.revisionId)).toEqual([]);
    expect(graph.advanceTargets(root.revisionId)).toEqual([one.revisionId, two.revisionId].sort());
    expect(graph.heads).toEqual([one.revisionId, two.revisionId].sort());
});

test('paired bases survive uneven edit chains without authorizing an automatic merge', async () => {
    const { alice, bob } = await setup();
    const root = (await snapshot(alice, 1)).revision;
    const left = (await snapshot(alice, 2, [root.revisionId])).revision;
    const right = (await snapshot(bob, 3, [root.revisionId])).revision;
    const fork = [left.revisionId, right.revisionId];
    const one = (await snapshot(alice, 4, fork)).revision;
    const two = (await snapshot(bob, 5, fork)).revision;
    const bases = [one.revisionId, two.revisionId].sort();
    const first = (await snapshot(alice, 6, bases)).revision;
    const peer = (await snapshot(bob, 7, bases)).revision;
    const latest = (await snapshot(alice, 8, [first.revisionId])).revision;
    const rows = [root, left, right, one, two, first, peer, latest];
    for (const order of [rows, [...rows].reverse()]) {
        const graph = await revisionGraph(vaultId, order);
        expect(graph.pairedBases()).toEqual(bases);
        expect(graph.plan(latest.revisionId)).toEqual({ kind: 'review', reason: 'ambiguous-base' });
        expect(graph.mergeTargets(peer.revisionId)).toEqual([]);
    }
    expect((await revisionGraph(vaultId, rows.slice(0, 3))).pairedBases()).toBeUndefined();
    expect((await revisionGraph(vaultId, rows.slice(1))).pairedBases()).toBeUndefined();
    const extra = (await snapshot(bob, 9, fork)).revision;
    expect((await revisionGraph(vaultId, [...rows, extra])).pairedBases()).toBeUndefined();
    const three = [...bases, extra.revisionId];
    const a = (await snapshot(alice, 10, three)).revision;
    const b = (await snapshot(bob, 11, three)).revision;
    const triple = await revisionGraph(vaultId, [...rows.slice(0, 5), extra, a, b]);
    expect(triple.heads).toHaveLength(2);
    expect(triple.pairedBases()).toBeUndefined();
});

test('a branch count above the signed parent limit cannot cause a partial merge', async () => {
    const author = await device();
    const base = (await snapshot(author, 1)).revision;
    const branches = await Promise.all(Array.from({ length: 65 }, (_, n) =>
        snapshot(author, n + 2, [base.revisionId]).then(value => value.revision)));
    const graph = await revisionGraph(vaultId, [base, ...branches]);
    expect(graph.plan(base.revisionId)).toEqual({ kind: 'review', reason: 'too-many-heads' });
    expect(graph.mergeTargets(branches[0].revisionId)).toEqual([]);
    expect(graph.advanceTargets(base.revisionId)).toEqual([]);
    expect(graph.heads).toHaveLength(65);
});
