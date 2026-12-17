import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { vaultMembership, type Enrollment, type VaultMember } from '@keewebx/mesh';
import { trystero } from '@keewebx/p2p/browser';
import type { PairTransport } from '@keewebx/p2p/transport';
import { browserMembership } from '../membership/registry';
import { browserRevisionPublisher, receiveBrowserRevisions } from '../revisions/publisher';
import { revisionTest } from './revision-storage-fixture';

const { file, vault: vaultId, open, signRevision, allow } = revisionTest;
const testKey = 'synthetic-key';

async function initialize() {
    const cache = await open();
    try {
        const keys = await generateIdentity();
        await cache.save();
        await cache.edit(store => store.add(keys, testKey));
        return { key: (await identity(keys)).publicKey, secret: nonce() };
    } finally { cache.db.close(); }
}

type Cache = Awaited<ReturnType<typeof open>>;

async function device(cache: Cache) {
    const [keys] = await cache.values(IDBKeyRange.only(testKey));
    return identity(keys as CryptoKeyPair);
}

// The runner exchanges only public proofs and a signed list. Private keys
// are never exported and remain in the originating profile on reload.
// Keep the fresh challenge in the receiving profile until its reply arrives.
let accept: ((reply: Enrollment) => Promise<unknown>) | undefined;
async function requestEnrollment(owner: string) {
    const cache = await open();
    try {
        const me = await device(cache);
        const proof = await vaultMembership(vaultId, owner, null).prove(me);
        const join = browserMembership(cache.db, file, vaultId, owner, allow).join(me.publicKey);
        accept = async reply => {
            try { await join.accept(reply); } finally { cache.db.close(); }
        };
        return { proof, request: join.request };
    } catch (error) {
        cache.db.close();
        throw error;
    }
}

async function select(node: Pick<VaultMember, 'deviceId' | 'proof'>, request: string) {
    const cache = await open();
    try {
        const me = await device(cache);
        const issuer = vaultMembership(vaultId, me.publicKey, null);
        const initial = await issuer.issue(me, [{ ...await issuer.prove(me), capabilities: ['submit'] }]);
        const next = await issuer.issue(me, [
            ...initial.list.members, { ...node, capabilities: ['storage-only'] }
        ]);
        const registry = browserMembership(cache.db, file, vaultId, me.publicKey, allow);
        const first = await registry.commit(null, initial.list);
        const checkpoint = await registry.commit(first, next.list);
        await registry.select(me.publicKey, node.deviceId, checkpoint);
        return await registry.approve(me, node.deviceId, request, checkpoint);
    } finally { cache.db.close(); }
}

async function install(reply: Enrollment) {
    const pending = accept;
    if (!pending) throw Error('Missing challenge');
    accept = undefined;
    await pending(reply);
}

async function run({ peer, secret, publish, first, stun, payload }: {
    peer: string; secret: string; publish: boolean; first: boolean; stun: string; payload?: string;
}) {
    const cache = await open();
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 22000);
    try {
        const me = await device(cache);
        const owner = publish ? me.publicKey : peer;
        const registry = browserMembership(cache.db, file, vaultId, owner, allow);
        const membership = await registry.load();
        if (!membership) throw Error('Missing membership');
        const digest = membership.checkpoint.digest;
        const { snapshots, queue } = cache.stores(file, vaultId, allow, digest);
        let attempts = 0;
        const sent: string[] = [];
        const transport: PairTransport = {
            open(route, events) {
                attempts++;
                // Simulate no route on the first wake after restart. The next
                // attempt uses the real browser transport and a fresh session.
                if (publish && !first && attempts === 1) {
                    queueMicrotask(() => events.closed());
                    return { async close() {}, async send() { throw Error('offline'); } };
                }
                const channel = trystero.open(route, {
                    ...events,
                    closed(error) {
                        // Stop the first publisher before its automatic retry
                        // so the test can reload both profiles with a pending row.
                        if (publish && first) abort.abort();
                        events.closed(error);
                    }
                });
                return {
                    close: () => channel.close(),
                    async send(frame, bytes, beforeDispatch) {
                        if (frame[0] === 'data') sent.push(frame[3]);
                        // Drop the first receipt only after durable readback.
                        if (first && frame[3] === 'stored') return abort.abort();
                        return channel.send(frame, bytes, beforeDispatch);
                    }
                };
            }
        };
        const link = {
            transport, identity: me, vaultId, peer: { key: peer, secret }, signal: abort.signal,
            network: { relays: ['wss://relay.example.org'], stun: [stun] }
        };
        const publisher = publish ? await browserRevisionPublisher(cache.db, file, owner, link, allow) : undefined;
        if (publisher && first) {
            if (!payload) throw Error('Missing test snapshot');
            const bytes = Uint8Array.from(atob(payload), c => c.charCodeAt(0));
            const revision = await signRevision(me, { vaultId, parents: [], timestamp: 1 }, bytes.buffer);
            await cache.edit(store => store.put(bytes.buffer, file));
            await publisher.stage({ revision, bytes: bytes.buffer });
        }
        const transfer = publisher ? publisher.wake() : receiveBrowserRevisions(cache.db, file, owner, link, allow);
        const result = first ? await revisionTest.failure(transfer) : await transfer;
        const pending = publisher && !first ? await publisher.pending() : (await queue.list(vaultId, peer)).length;
        const history = await snapshots.list(vaultId);
        const verified = await snapshots.read(vaultId, history[0].revisionId);
        if (!verified) throw Error('Missing persisted bytes');
        const selected = publish && await registry.selected(owner, peer);
        return {
            result, attempts, sent, pending, versions: history.length,
            confirmed: publisher && !first ? await publisher.stored(verified.revision) :
                !!selected && await queue.stored(selected, verified.revision),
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

export const revisionTransfer = { initialize, requestEnrollment, select, install, run, readBack };
Object.assign(window, { revisionTransfer });
