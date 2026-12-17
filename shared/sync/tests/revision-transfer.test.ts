import { expect, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { route } from '@keewebx/p2p/pairing';
import type { ChannelEvents, PairTransport } from '@keewebx/p2p/transport';
import { signRevision, type RevisionSnapshot, type RevisionStore } from '../src/revision';
import { pinLink, runRevisionLink } from '../src/revision-link';
import { revisionQueue, type QueuedRevision, type RevisionQueueStore } from '../src/revision-queue';
import { receiveRevisions, uploadRevisions } from '../src/revision-transfer';

type Inspect = (frame: string[], bytes?: Uint8Array) => void;

// Ordered delivery, including shutdown. Keep the real proofs, sequence
// numbers and signature checks even when testing a hostile wire.
function wire(inspect?: Inspect) {
    const ends: ChannelEvents[] = [];
    const rooms: string[] = [];
    const bindings = [nonce(), nonce()];
    let next = Promise.resolve();
    function deliver(task: () => Promise<void> | void) {
        next = next.then(task).catch(error => {
            for (const end of ends) end.closed(error);
        });
    }
    const transport: PairTransport = {
        open({ room }, events) {
            const i = ends.push(events) - 1;
            rooms.push(room);
            if (ends.length === 2) ends.forEach((end, n) =>
                deliver(() => end.connected(bindings[n], bindings[1 - n])));
            return {
                async send(frame, bytes) {
                    const copy = frame.slice(), payload = bytes?.slice();
                    deliver(() => {
                        inspect?.(copy, payload);
                        return ends[1 - i].message(copy, payload);
                    });
                },
                async close() { deliver(() => ends[1 - i]?.closed()); }
            };
        }
    };
    return { transport, rooms };
}

async function setup() {
    const [author, node] = await Promise.all([generateIdentity().then(identity), generateIdentity().then(identity)]);
    const vaultId = nonce(), secret = nonce(), peer = node.publicKey;
    const network = { relays: ['wss://relay.example.org'], stun: [] };
    const grants = { send: nonce(), receive: nonce() };
    const source = new Map<string, RevisionSnapshot>();
    const stored = new Map<string, RevisionSnapshot>();
    const pending = new Map<string, QueuedRevision>();
    const outbox: RevisionQueueStore = {
        async insert(row, guard) {
            guard();
            if (pending.has(row.revisionId)) return false;
            pending.set(row.revisionId, row);
            return true;
        },
        async list() { return [...pending.values()]; },
        async has(row) { return pending.get(row.revisionId)?.entryId === row.entryId; },
        async remove(row, guard) {
            guard();
            return pending.get(row.revisionId)?.entryId === row.entryId && pending.delete(row.revisionId);
        }
    };
    const store: RevisionStore = {
        async putIfAbsent(snapshot, guard) {
            guard();
            const id = snapshot.revision.revisionId;
            if (stored.has(id)) throw Error('redundant upload');
            stored.set(id, snapshot);
        },
        async read(_, id) { return stored.get(id); },
        async list() { throw Error('no read grant'); }
    };
    const common = { network, vaultId, signal: new AbortController().signal };
    const from = {
        ...common, identity: author, peer: { key: peer, secret },
        grant: (id: string, key: string) => id === vaultId && key === peer ? grants.send : undefined
    };
    const to = {
        ...common, identity: node, peer: { key: author.publicKey, secret },
        grant: (id: string, key: string) => id === vaultId && key === author.publicKey ? grants.receive : undefined
    };
    const queue = () => revisionQueue(outbox, { async read(_, id) { return source.get(id); } }, author.publicKey, from.grant);
    async function enqueue() {
        const bytes = crypto.getRandomValues(new Uint8Array(36)).buffer;
        const revision = await signRevision(author, { vaultId, timestamp: 1, parents: [...source.keys()] }, bytes);
        source.set(revision.revisionId, { revision, bytes });
        await queue().enqueue({ vaultId, peer, revisionId: revision.revisionId });
        return revision.revisionId;
    }
    function transfer(inspect?: Inspect) {
        const { transport, rooms } = wire(inspect);
        const result = Promise.allSettled([
            uploadRevisions({ ...from, transport }, queue()), receiveRevisions({ ...to, transport }, store)
        ]);
        return { result, rooms };
    }
    return { transfer, enqueue, queue, pending, source, stored, store, grants, from, to };
}

test('one isolated, authenticated session flushes several revisions, preserving order', async () => {
    const f = await setup();
    const id = await f.enqueue(), child = await f.enqueue();
    const frames: string[] = [];
    const { result, rooms } = f.transfer(frame => { if (frame[0] === 'data') frames.push(frame[3]); });
    expect(await result).toEqual([{ status: 'fulfilled', value: 2 }, { status: 'fulfilled', value: undefined }]);
    expect(frames).toEqual(['offer', 'send', 'snapshot', 'stored', 'offer', 'send', 'snapshot', 'stored', 'end']);
    expect([...f.stored.keys()]).toEqual([id, child]);
    expect(f.stored).toEqual(f.source);
    expect(f.pending.size).toBe(0);
    expect(rooms).toHaveLength(2);
    expect(rooms[0]).toBe(rooms[1]);
    expect(rooms[0]).not.toBe((await route(f.from.peer.secret, f.from.network, 'sync')).room);
});

test('empty, denied, aborted or stale queues never start discovery', async () => {
    const f = await setup();
    const { rooms, transport } = wire();
    const link = { ...f.from, transport };
    expect(await uploadRevisions(link, f.queue())).toBe(0);
    await f.enqueue();
    await expect(uploadRevisions({ ...link, signal: AbortSignal.abort() }, f.queue())).rejects.toThrow('access denied');
    await expect(receiveRevisions({ ...f.to, transport, grant: () => undefined }, f.store)).rejects.toThrow('access denied');
    f.grants.send = nonce();
    await expect(uploadRevisions(link, f.queue())).rejects.toThrow('stale grant');
    expect(rooms).toHaveLength(0);
    expect(f.pending.size).toBe(1);
});

test('lost receipt retries only the unconfirmed metadata with a fresh challenge', async () => {
    const f = await setup();
    await f.enqueue();
    const second = await f.enqueue();
    const challenges: string[] = [];
    let payloads = 0;
    function inspect(frame: string[]) {
        if (frame[3] === 'snapshot') payloads++;
        if (frame[3] === 'stored' && frame[5] === second) {
            challenges.push(frame[4]);
            if (challenges.length === 1) throw Error('lost receipt');
        }
    }
    expect((await f.transfer(inspect).result)[0].status).toBe('rejected');
    expect(f.stored.size).toBe(2);
    expect([...f.pending.keys()]).toEqual([second]);
    expect((await f.transfer(inspect).result)[0]).toEqual({ status: 'fulfilled', value: 1 });
    expect(new Set(challenges).size).toBe(2);
    expect(payloads).toBe(2);
    expect(f.pending.size).toBe(0);
});

for (const op of ['offer', 'send', 'snapshot', 'stored']) {
    test('tampering with ' + op + ' cannot acknowledge or substitute bytes', async () => {
        const f = await setup();
        await f.enqueue();
        const attempt = f.transfer((frame, bytes) => {
            if (frame[3] !== op) return;
            if (bytes) bytes[0] ^= 1;
            else frame[4] = nonce();
        });
        expect((await attempt.result)[0].status).toBe('rejected');
        expect(f.pending.size).toBe(1);
        expect(f.stored.size).toBe(op === 'stored' ? 1 : 0);
    });
}

test('a changed storage identity fails during authentication before any metadata', async () => {
    const f = await setup();
    await f.enqueue();
    f.to.identity = await identity(await generateIdentity());
    const data: string[] = [];
    const attempt = f.transfer(frame => { if (frame[0] === 'data') data.push(frame[3]); });
    expect((await attempt.result)[0].status).toBe('rejected');
    expect(new Set(attempt.rooms).size).toBe(2);
    expect(data).toEqual([]);
    expect(f.pending.size).toBe(1);
});

test('the selected peer cannot be replaced while fetching the queue', async () => {
    const f = await setup();
    await f.enqueue();
    const attempt = f.transfer();
    f.from.peer.key = f.from.identity.publicKey;
    f.from.peer.secret = nonce();
    expect((await attempt.result)[0]).toEqual({ status: 'fulfilled', value: 1 });
    expect(new Set(attempt.rooms).size).toBe(1);
});

test('changing the send grant before a payload request stops the upload', async () => {
    const f = await setup();
    await f.enqueue();
    let sent = false;
    const attempt = f.transfer(frame => {
        if (frame[3] === 'send') f.grants.send = nonce();
        if (frame[3] === 'snapshot') sent = true;
    });
    expect((await attempt.result)[0].status).toBe('rejected');
    expect(sent).toBeFalse();
    expect(f.pending.size).toBe(1);
});

test('revocation at the commit boundary blocks both persistence and acknowledgement', async () => {
    const f = await setup();
    await f.enqueue();
    const put = f.store.putIfAbsent;
    f.store.putIfAbsent = (snapshot, guard) => {
        f.grants.receive = nonce();
        return put(snapshot, guard);
    };
    expect((await f.transfer().result)[0].status).toBe('rejected');
    expect(f.stored.size).toBe(0);
    expect(f.pending.size).toBe(1);
});

test('a signed session frame is not a valid storage receipt by itself', async () => {
    const f = await setup();
    const id = await f.enqueue();
    const { transport } = wire();
    const malicious = runRevisionLink(pinLink({ ...f.to, transport }), 'store', endpoint => ({
        async message([, request]) {
            await endpoint.send(['stored', request, id, '0'.repeat(128)]);
        }
    }));
    const [sender] = await Promise.allSettled([uploadRevisions({ ...f.from, transport }, f.queue()), malicious]);
    expect(sender.status).toBe('rejected');
    expect(f.pending.size).toBe(1);
});

test('an authenticated publisher cannot request a download or send an unsolicited snapshot', async () => {
    const f = await setup();
    const id = await f.enqueue();
    for (const op of ['read', 'snapshot']) {
        const { transport } = wire();
        const replies: string[][] = [];
        const malicious = runRevisionLink(pinLink({ ...f.from, transport }), 'publish', endpoint => ({
            ready() { void endpoint.send([op, nonce(), id], new Uint8Array([1]).buffer).catch(endpoint.fail); },
            async message(frame) { replies.push(frame); endpoint.finish(); }
        }));
        const [node] = await Promise.allSettled([receiveRevisions({ ...f.to, transport }, f.store), malicious]);
        expect(node.status).toBe('rejected');
        expect(replies).toEqual([]);
        expect(f.stored.size).toBe(0);
    }
});

test('lock while the verified receipt is in flight preserves the sender queue', async () => {
    const f = await setup();
    const abort = new AbortController();
    f.from.signal = abort.signal;
    await f.enqueue();
    const attempt = f.transfer(frame => {
        if (frame[3] === 'stored') abort.abort();
    });
    expect((await attempt.result)[0].status).toBe('rejected');
    expect(f.stored.size).toBe(1);
    expect(f.pending.size).toBe(1);
});

test('aborting before receipt verification cannot clear the pending row', async () => {
    const f = await setup();
    await f.enqueue();
    const { transport } = wire();
    const abort = new AbortController();
    const queue = f.queue();
    let attempt: Promise<boolean> | undefined;
    const sender = uploadRevisions({ ...f.from, transport, signal: abort.signal }, {
        ...queue,
        retry(row, session) {
            attempt = queue.retry(row, {
                get peer() { return session.peer; },
                async put(...args) {
                    const reply = await session.put(...args);
                    abort.abort();
                    return reply;
                }
            });
            return attempt;
        }
    });
    const [result] = await Promise.allSettled([sender, receiveRevisions({ ...f.to, transport }, f.store)]);
    expect(result.status).toBe('rejected');
    expect(attempt).toBeDefined();
    await expect(attempt).rejects.toThrow('wrong peer');
    expect(f.stored.size).toBe(1);
    expect(f.pending.size).toBe(1);
});
