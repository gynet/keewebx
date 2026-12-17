import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import {
    revisionNode, signRevision, verifyStoredReceipt, type RevisionReceipt, type RevisionSnapshot
} from '../src/revision';
import {
    revisionQueue, type QueuedRevision, type RevisionQueueKey, type RevisionQueueStore, type RevisionUpload
} from '../src/revision-queue';

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function sqlite(path = ':memory:') {
    const db = new Database(path);
    let closed = false;
    const close = () => { if (!closed) db.close(); closed = true; };
    cleanup.push(close);
    db.run(`CREATE TABLE IF NOT EXISTS outbox (
        vaultId TEXT, peer TEXT, revisionId TEXT, grantId TEXT NOT NULL, entryId TEXT NOT NULL,
        PRIMARY KEY(vaultId, peer, revisionId)
    ) WITHOUT ROWID`);
    db.run(`CREATE TABLE IF NOT EXISTS receipts (
        vaultId TEXT, peer TEXT, revisionId TEXT, grantId TEXT, requestId TEXT NOT NULL, signature TEXT NOT NULL,
        PRIMARY KEY(vaultId, peer, revisionId, grantId)
    ) WITHOUT ROWID`);
    const proofMatch = 'WHERE vaultId=? AND peer=? AND revisionId=? AND grantId=?';
    const match = proofMatch + ' AND entryId=?';
    const proofIds = (e: QueuedRevision) => [e.vaultId, e.peer, e.revisionId, e.grantId];
    const ids = (e: QueuedRevision) => [...proofIds(e), e.entryId];
    const deleteEntry = (entry: QueuedRevision) => db.query('DELETE FROM outbox ' + match).run(...ids(entry)).changes === 1;
    const proof = (entry: QueuedRevision) => db.query<RevisionReceipt, string[]>(
        'SELECT requestId, revisionId, signature FROM receipts ' + proofMatch
    ).get(...proofIds(entry));
    const commitReceipt = db.transaction((entry: QueuedRevision, receipt: RevisionReceipt, guard: () => void) => {
        if (!deleteEntry(entry)) return false;
        if (receipt.revisionId !== entry.revisionId) throw Error('unexpected receipt');
        db.query(`INSERT INTO receipts VALUES (?,?,?,?,?,?)
            ON CONFLICT DO UPDATE SET requestId=excluded.requestId, signature=excluded.signature`)
            .run(...proofIds(entry), receipt.requestId, receipt.signature);
        guard();
        return true;
    });
    const store: RevisionQueueStore = {
        async insert(entry, guard) {
            guard();
            return db.query('INSERT INTO outbox VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING').run(...ids(entry)).changes === 1;
        },
        async list(vault, peer) {
            return db.query<QueuedRevision, [string, string]>('SELECT * FROM outbox WHERE vaultId=? AND peer=?').all(vault, peer);
        },
        async has(entry) { return !!db.query('SELECT 1 FROM outbox ' + match).get(...ids(entry)); },
        async remove(entry, guard) {
            guard();
            return deleteEntry(entry);
        },
        async acknowledge(entry, receipt, guard) {
            return commitReceipt(entry, receipt, guard);
        }
    };
    return { store, proof, close };
}

const device = () => generateIdentity().then(identity);

async function setup() {
    const [author, remote] = await Promise.all([device(), device()]);
    const vaultId = nonce(), peer = remote.publicKey;
    const bytes = Uint8Array.of(9, 2, 0, 1).buffer;
    const revision = await signRevision(author, { vaultId, parents: [], timestamp: 1 }, bytes);
    const key = { vaultId, peer, revisionId: revision.revisionId };
    const source = { revision, bytes };
    const local = { async read(): Promise<RevisionSnapshot | undefined> { return source; } };
    const grants = new Map([[peer, nonce()]]);
    const open = (store: RevisionQueueStore) => revisionQueue(store, local, author.publicKey,
        (vault, target) => vault === vaultId ? grants.get(target) : undefined);

    let commits = 0;
    const received = new Map<string, RevisionSnapshot>();
    const receiveGrant = nonce();
    const node = revisionNode({
        async putIfAbsent(snapshot, guard) {
            const id = snapshot.revision.revisionId;
            if (!received.has(id)) {
                guard();
                received.set(id, snapshot);
                commits++;
            }
        },
        async read(_, id) { return received.get(id); },
        async list() { return [...received.values()].map(item => item.revision); }
    }, remote, vaultId, (_, sender) => sender === author.publicKey ? receiveGrant : undefined);
    const session: RevisionUpload = {
        peer,
        async publish(request, snapshot, guard, beforePayload) {
            guard();
            await beforePayload();
            return node.put(author.publicKey, request, snapshot);
        }
    };
    return { open, local, grants, author, source, key, session, commits: () => commits };
}

/** Stop after the peer commits, leaving the sender waiting for its signed receipt. */
async function holdReceipt(queue: ReturnType<typeof revisionQueue>, key: RevisionQueueKey, session: RevisionUpload) {
    const entry = await queue.enqueue(key);
    if (!entry) throw Error('Expected a new queue entry');
    const committed = Promise.withResolvers<RevisionReceipt>();
    const reply = Promise.withResolvers<RevisionReceipt>();
    const result = queue.retry(entry, { ...session, async publish(...args) {
        committed.resolve(await session.publish(...args));
        return reply.promise;
    } });
    const receipt = await Promise.race([committed.promise, result]);
    if (typeof receipt === 'boolean') throw Error('Retry finished before reaching the peer');
    return {
        entry,
        release() {
            reply.resolve(receipt);
            return result;
        }
    };
}

test('SQLite restores pending IDs and persists only a fresh verified receipt after retry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'revision-queue-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'outbox.sqlite');
    const { open, key, source, session, commits } = await setup();
    const disk = sqlite(path);
    const first = open(disk.store);
    const input = { ...key, ...source };
    const entry = (await first.enqueue(input))!;
    input.revisionId = nonce();
    expect(await first.enqueue(key)).toBeUndefined();
    expect(Object.keys(entry).sort()).toEqual(['entryId', 'grantId', 'peer', 'revisionId', 'vaultId']);
    await expect(first.retry(entry, { ...session, async publish() { throw Error('offline'); } })).rejects.toThrow('offline');
    expect(commits()).toBe(0);
    let lost!: RevisionReceipt;
    await expect(first.retry(entry, { ...session, async publish(...args) {
        lost = await session.publish(...args);
        throw Error('disconnected');
    } })).rejects.toThrow('disconnected');
    expect(commits()).toBe(1);
    disk.close();

    const reopened = sqlite(path);
    const second = open(reopened.store);
    const pending = () => second.pending(key.vaultId, key.peer);
    const [restored] = await pending();
    expect(restored).toEqual(entry);
    expect(reopened.proof(restored)).toBeNull();
    await expect(second.retry(restored, { ...session, async publish(id) {
        expect(id).not.toBe(lost.requestId);
        return lost;
    } })).rejects.toThrow('unexpected receipt');
    await expect(second.retry(restored, { ...session, async publish(requestId) {
        return { ...lost, requestId };
    } })).rejects.toThrow('signature');
    expect(await pending()).toEqual([entry]);
    expect(reopened.proof(restored)).toBeNull();
    let accepted!: RevisionReceipt;
    expect(await second.retry(restored, { ...session, async publish(...args) {
        accepted = await session.publish(...args);
        return accepted;
    } })).toBe(true);
    expect(commits()).toBe(1);
    reopened.close();

    const saved = sqlite(path);
    expect(await open(saved.store).pending(key.vaultId, key.peer)).toEqual([]);
    const proof = saved.proof(entry)!;
    expect(proof).toEqual(accepted);
    expect(proof.requestId).not.toBe(lost.requestId);
    await verifyStoredReceipt(key.peer, source.revision, proof);
    expect(saved.proof({ ...entry, vaultId: nonce() })).toBeNull();
    expect(saved.proof({ ...entry, peer: source.revision.deviceId })).toBeNull();
    expect(saved.proof({ ...entry, revisionId: nonce() })).toBeNull();
    expect(saved.proof({ ...entry, grantId: nonce() })).toBeNull();
});

test('a rotated grant cannot admit a pending insert, and a foreign vault cannot supply retry data', async () => {
    const { open, key, local, grants, source, author, session, commits } = await setup();
    const { store } = sqlite();
    const queue = open(store);
    const insert = store.insert;
    store.insert = async (row, guard) => {
        grants.set(key.peer, nonce());
        return insert(row, guard);
    };
    await expect(queue.enqueue(key)).rejects.toThrow('access denied');
    expect(await queue.pending(key.vaultId, key.peer)).toEqual([]);
    store.insert = insert;
    const entry = (await queue.enqueue(key))!;
    const fields = { vaultId: nonce(), parents: [], timestamp: 1 };
    const revision = await signRevision(author, fields, source.bytes);
    local.read = async () => ({ ...source, revision });
    await expect(queue.retry(entry, session)).rejects.toThrow('revision header');
    expect(commits()).toBe(0);
    expect(await store.has(entry)).toBe(true);
});

test('concurrent retries send once per key, keeping independent peer queues separate', async () => {
    const { open, key, grants, session } = await setup();
    const { store } = sqlite();
    const queue = open(store);
    const other = (await device()).publicKey;
    grants.set(other, nonce());
    const entry = (await queue.enqueue(key))!;
    const alternate = (await queue.enqueue({ ...key, peer: other }))!;
    let calls = 0;
    const channel: RevisionUpload = { ...session, publish(...args) { calls++; return session.publish(...args); } };
    expect(await Promise.all([queue.retry(entry, channel), open(store).retry(entry, channel)])).toEqual([true, false]);
    expect(await queue.retry(entry, channel)).toBe(false);
    await expect(queue.retry(alternate, channel)).rejects.toThrow('wrong peer');
    expect(calls).toBe(1);
    expect(await queue.pending(key.vaultId, other)).toEqual([alternate]);
    await expect(queue.retry(alternate, { ...session, peer: other })).rejects.toThrow('signature');
    expect(await store.has(alternate)).toBe(true);
});

test('a new grant can send immediately and a late receipt cannot release its lock', async () => {
    const { open, key, grants, session, commits } = await setup();
    const { store, proof } = sqlite();
    const first = open(store);
    const old = await holdReceipt(first, key, session);

    // Another tab revokes the grant and clears its row without settling the upload.
    grants.delete(key.peer);
    expect(await store.remove(old.entry, () => {})).toBe(true);
    grants.set(key.peer, nonce());
    const second = open(store);
    const current = await holdReceipt(second, key, session);
    expect(current.entry.grantId).not.toBe(old.entry.grantId);
    expect(await store.has(current.entry)).toBe(true);

    await expect(old.release()).rejects.toThrow('access denied');
    expect(await first.cancel(old.entry)).toBe(false);
    expect(await first.retry(current.entry, session)).toBe(false);
    expect(await second.pending(key.vaultId, key.peer)).toEqual([current.entry]);
    expect(proof(current.entry)).toBeNull();
    expect(await current.release()).toBe(true);
    expect(proof(old.entry)).toBeNull();
    expect(proof(current.entry)).not.toBeNull();
    expect(await first.pending(key.vaultId, key.peer)).toEqual([]);
    expect(commits()).toBe(1);
});

test('a forged entry ID cannot bypass or cancel the active sender for the same grant', async () => {
    const { open, key, session } = await setup();
    const { store } = sqlite();
    const { entry, release } = await holdReceipt(open(store), key, session);
    const forged = { ...entry, entryId: nonce() };
    const other = open({ ...store, async has() { throw Error('A duplicate reached storage'); } });
    expect(await other.retry(forged, session)).toBe(false);
    expect(await other.cancel(forged)).toBe(false);
    expect(await other.cancel({ ...entry, grantId: nonce() })).toBe(false);
    expect(await other.retry(entry, session)).toBe(false);
    expect(await release()).toBe(true);
    expect(await store.has(entry)).toBe(false);
});

test('cancel during delivery invalidates the receipt and stale handles cannot affect a requeue', async () => {
    const { open, key, session } = await setup();
    const { store, proof } = sqlite();
    const queue = open(store);
    const old = (await queue.enqueue(key))!;
    const result = await queue.retry(old, { ...session, async publish(...args) {
        const receipt = await session.publish(...args);
        expect(await queue.cancel(old)).toBe(true);
        expect((await queue.enqueue(key))!.entryId).not.toBe(old.entryId);
        return receipt;
    } });
    expect(result).toBe(false);
    expect(proof(old)).toBeNull();
    expect(await queue.cancel(old)).toBe(false);
    expect(await queue.retry(old, session)).toBe(false);
    const [replacement] = await queue.pending(key.vaultId, key.peer);
    expect(await queue.retry(replacement, session)).toBe(true);
});

test('an external replacement between receipt verification and deletion survives compare-and-delete', async () => {
    const { open, key, session } = await setup();
    const { store, proof } = sqlite();
    const queue = open(store);
    const old = (await queue.enqueue(key))!;
    const acknowledge = store.acknowledge;
    store.acknowledge = async (row, receipt, guard) => {
        expect(await store.remove(row, () => {})).toBe(true);
        await queue.enqueue(key);
        return acknowledge(row, receipt, guard);
    };
    expect(await queue.retry(old, session)).toBe(false);
    const [next] = await queue.pending(key.vaultId, key.peer);
    expect(next.entryId).not.toBe(old.entryId);
    expect(proof(old)).toBeNull();
});

test('an external cancellation before payload dispatch prevents both upload and proof', async () => {
    const { open, key, session, commits } = await setup();
    const { store, proof } = sqlite();
    const queue = open(store);
    const entry = (await queue.enqueue(key))!;
    await expect(queue.retry(entry, { ...session, async publish(...args) {
        expect(await store.remove(entry, () => {})).toBe(true);
        return session.publish(...args);
    } })).rejects.toThrow('inactive upload');
    expect(commits()).toBe(0);
    expect(proof(entry)).toBeNull();
});

test('revocation, replacement grants and stale sessions block disclosure, including after restart', async () => {
    const { open, grants, key, local, source, session } = await setup();
    const { store } = sqlite();
    const queue = open(store);
    const entry = (await queue.enqueue(key))!;
    const channel = { peer: key.peer, async publish(): Promise<RevisionReceipt> { throw Error('unexpected send'); } };
    grants.delete(key.peer);
    await expect(queue.enqueue(key)).rejects.toThrow('access denied');
    await expect(queue.retry(entry, channel)).rejects.toThrow('access denied');
    grants.set(key.peer, nonce());
    await expect(open(store).retry(entry, channel)).rejects.toThrow('access denied');
    expect(await queue.cancel(entry)).toBe(true);
    const current = (await queue.enqueue(key))!;
    local.read = async () => { channel.peer = nonce(); return source; };
    await expect(queue.retry(current, channel)).rejects.toThrow('wrong peer');
    local.read = async () => { grants.delete(key.peer); return source; };
    await expect(queue.retry(current, session)).rejects.toThrow('access denied');
    expect(await store.has(current)).toBe(true);
});

test('revocation blocks a delayed send and rolls back both deletion and proof on acknowledgement', async () => {
    const { open, grants, key, session, commits } = await setup();
    const { store, proof } = sqlite();
    const queue = open(store);
    const entry = (await queue.enqueue(key))!;
    await expect(queue.retry(entry, { ...session, async publish(...args) {
        grants.delete(key.peer);
        return session.publish(...args);
    } })).rejects.toThrow('access denied');
    expect(commits()).toBe(0);
    await queue.cancel(entry);
    grants.set(key.peer, nonce());
    const current = (await queue.enqueue(key))!;
    const acknowledge = store.acknowledge;
    store.acknowledge = async (row, receipt, guard) => {
        grants.delete(key.peer);
        return acknowledge(row, receipt, guard);
    };
    await expect(queue.retry(current, session)).rejects.toThrow('access denied');
    expect(commits()).toBe(1);
    expect(await store.has(current)).toBe(true);
    expect(proof(current)).toBeNull();
});

test('every retry reads, authenticates and detaches the requested snapshot before handing it off', async () => {
    const { open, key, local, source, author, session } = await setup();
    const { store } = sqlite();
    const queue = open(store);
    const entry = (await queue.enqueue(key))!;
    local.read = async () => undefined;
    await expect(queue.retry(entry, session)).rejects.toThrow('missing revision');
    local.read = async () => ({ ...source, bytes: Uint8Array.of(0).buffer });
    await expect(queue.retry(entry, session)).rejects.toThrow('snapshot digest');
    const fields = { vaultId: key.vaultId, parents: [], timestamp: 2 };
    const different = await signRevision(author, fields, source.bytes);
    local.read = async () => ({ ...source, revision: different });
    await expect(queue.retry(entry, session)).rejects.toThrow('wrong revision');
    const foreign = await signRevision(await device(), fields, source.bytes);
    const other = (await queue.enqueue({ ...key, revisionId: foreign.revisionId }))!;
    local.read = async () => ({ ...source, revision: foreign });
    await expect(queue.retry(other, session)).rejects.toThrow('wrong revision');
    local.read = async () => source;
    await expect(queue.retry(entry, { ...session, async publish(_, copy) {
        expect(copy.revision).not.toBe(source.revision);
        new Uint8Array(copy.bytes).fill(0);
        throw Error('interrupted');
    } })).rejects.toThrow('interrupted');
    expect(await queue.retry(entry, session)).toBe(true);
});
