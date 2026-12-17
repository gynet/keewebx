import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { trystero } from '@keewebx/p2p/browser';
import type { PairTransport } from '@keewebx/p2p/transport';
import { uploadRevisions, receiveRevisions } from '@keewebx/sync/revision-transfer';
import { revisionTest } from './revision-storage-fixture';

const { vault: vaultId, open, revisionQueue, signRevision, allow } = revisionTest;
const testKey = 'synthetic-key';
const testGrant = 'synthetic-grant';

async function initialize() {
    const cache = await open();
    try {
        const keys = await generateIdentity();
        await cache.save();
        await cache.edit(store => {
            store.add(keys, testKey);
            store.add(nonce(), testGrant);
        });
        return { key: (await identity(keys)).publicKey, secret: nonce() };
    } finally { cache.db.close(); }
}

async function run({ peer, secret, publish, first, stun, payload }: {
    peer: string; secret: string; publish: boolean; first: boolean; stun: string; payload?: string;
}) {
    const cache = await open();
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 22000);
    try {
        const [keys] = await cache.values(IDBKeyRange.only(testKey));
        const [grantId] = await cache.values(IDBKeyRange.only(testGrant));
        if (typeof grantId !== 'string') throw Error('Missing test grant');
        const me = await identity(keys as CryptoKeyPair);
        const { snapshots, queue } = cache.stores();
        const grant = (id: string, target: string) => id === vaultId && peer === target ? grantId : undefined;
        const outbox = revisionQueue(queue, snapshots, me.publicKey, grant);
        if (publish && first) {
            await cache.authorize([{ vaultId, peer, grantId }]);
            if (!payload) throw Error('Missing test snapshot');
            const bytes = Uint8Array.from(atob(payload), c => c.charCodeAt(0));
            const revision = await signRevision(me, { vaultId, parents: [], timestamp: 1 }, bytes.buffer);
            await snapshots.putIfAbsent({ revision, bytes: bytes.buffer }, allow);
            await outbox.enqueue({ vaultId, peer, revisionId: revision.revisionId });
        }
        const sent: string[] = [];
        const transport: PairTransport = {
            open(route, events) {
                const channel = trystero.open(route, events);
                return {
                    close: () => channel.close(),
                    async send(frame, bytes) {
                        if (frame[0] === 'data') sent.push(frame[3]);
                        // Drop the first receipt only after durable readback.
                        if (first && frame[3] === 'stored') return abort.abort();
                        return channel.send(frame, bytes);
                    }
                };
            }
        };
        const link = {
            transport, identity: me, vaultId, peer: { key: peer, secret }, grant, signal: abort.signal,
            network: { relays: ['wss://relay.example.org'], stun: [stun] }
        };
        const transfer = publish ? uploadRevisions(link, outbox) : receiveRevisions(link, snapshots);
        const result = first ? await revisionTest.failure(transfer) : await transfer;
        const pending = await outbox.pending(vaultId, peer);
        const history = await snapshots.list(vaultId);
        const verified = await snapshots.read(vaultId, history[0].revisionId);
        if (!verified) throw Error('Missing persisted bytes');
        return {
            result, sent, pending: pending.length, versions: history.length,
            revision: verified.revision.revisionId, size: verified.bytes.byteLength
        };
    } finally {
        clearTimeout(timer);
        abort.abort();
        cache.db.close();
    }
}

// Read independently after the transport closed. The test runner holds the
// credentials and checks the database. Neither browser gets the master key.
async function readBack(id: string) {
    const cache = await open();
    try {
        const snapshot = await cache.stores().snapshots.read(vaultId, id);
        if (!snapshot) throw Error('Missing revision');
        const bytes = new Uint8Array(snapshot.bytes);
        const chunks: string[] = [];
        for (let i = 0; i < bytes.length; i += 8192) {
            chunks.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
        }
        return btoa(chunks.join(''));
    } finally { cache.db.close(); }
}

export const revisionTransfer = { initialize, run, readBack };
Object.assign(window, { revisionTransfer });
