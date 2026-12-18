import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import type { ChannelEvents, PairTransport } from '@keewebx/p2p/transport';
import { signRevision, type RevisionSnapshot, type RevisionStore } from '../src/revision';
import { revisionQueue, type QueuedRevision, type RevisionQueueStore } from '../src/revision-queue';
import { receiveRevisions, uploadRevisions } from '../src/revision-transfer';

type Inspect = (frame: string[], bytes?: Uint8Array) => void;

// Ordered delivery, including shutdown. Keep the real proofs, sequence
// numbers and signature checks even when testing a hostile wire.
export function wire(inspect?: Inspect) {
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

export async function setup() {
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
        async acknowledge(row, _, guard) { return this.remove(row, guard); },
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
    return { transfer, enqueue, queue, pending, outbox, source, stored, store, grants, from, to };
}
