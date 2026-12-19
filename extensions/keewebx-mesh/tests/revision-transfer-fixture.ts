import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { deviceKey } from '../records';
import { vaultMembership } from '@keewebx/mesh';
import { deliverRemoval, receiveRemoval } from '../membership/removal-channel';
import { inviteMember, joinVault, offerRefresh, receiveRefresh } from '../membership/channel';
import { deliverIntroduction, receiveIntroduction } from '../membership/introduction-channel';
import { browserIntroductions } from '../membership/introductions';
import { checkPresence } from '../membership/presence';
import { trystero } from '@keewebx/p2p/browser';
import type { PairTransport } from '@keewebx/p2p/transport';
import { browserMembership } from '../membership/registry';
import { refreshNetwork } from '../network/roster-channel';
import { browserRevisionPublisher, receiveBrowserRevisions } from '../revisions/publisher';
import { revisionTest } from './revision-storage-fixture';

const { file, vault: vaultId, open, signRevision, allow } = revisionTest;
const testKey = deviceKey();

async function initialize({ empty = false } = {}) {
    const cache = await open();
    try {
        const keys = await generateIdentity();
        if (!empty) await cache.save();
        await cache.edit(store => store.add(keys, testKey));
        return { key: (await identity(keys)).publicKey, secret: nonce() };
    } finally { cache.db.close(); }
}

type Cache = Awaited<ReturnType<typeof open>>;

async function device(cache: Cache) {
    const [keys] = await cache.values(IDBKeyRange.only(testKey));
    return identity(keys as CryptoKeyPair);
}

interface PeerOptions {
    peer: string;
    secret: string;
    publish: boolean;
    stun: string;
}

function dropReceipt(abort: AbortController, op: string): PairTransport {
    return {
        open(route, events) {
            const channel = trystero.open(route, events);
            return {
                close: () => channel.close(),
                async send(frame, bytes, beforeDispatch) {
                    if (frame[3] === op) return abort.abort();
                    return channel.send(frame, bytes, beforeDispatch);
                }
            };
        }
    };
}

// Only pairing information is provisioned by the harness. Both ends pin
// their own keys, the vault and the owner before WebRTC discovery.
async function enroll({ peer, secret, publish, stun, interrupt, reader }: PeerOptions & {
    interrupt: boolean; reader?: boolean;
}) {
    const cache = await open();
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 22000);
    try {
        const me = await device(cache);
        const owner = publish ? me.publicKey : peer;
        const registry = browserMembership(cache.db, file, vaultId, owner, allow);
        const link = {
            transport: interrupt && !publish ? dropReceipt(abort, 'installed') : trystero,
            identity: me, peer: { key: peer, secret }, signal: abort.signal,
            network: { relays: ['wss://relay.example.org'], stun: [stun] }, current: allow
        };
        let result: Promise<string>;
        if (publish) {
            const existing = await registry.load();
            const issuer = vaultMembership(vaultId, owner, null);
            const expected = existing?.checkpoint ?? await registry.commit(null,
                (await issuer.issue(me, [{ ...await issuer.prove(me), capabilities: ['submit'] }])).list);
            result = inviteMember(cache.db, file, link, {
                expected, recipient: peer, capabilities: reader ? ['read'] : ['storage-only']
            });
        } else {
            result = joinVault(cache.db, file, link, { vaultId, ownerKey: peer, recipient: me.publicKey });
        }
        const outcome = interrupt ? await revisionTest.failure(result) : await result;
        const membership = await registry.load();
        if (!membership) throw Error('Enrollment not persisted');
        if (publish && reader) {
            const blocked = await revisionTest.failure(registry.selected(me.publicKey, peer));
            if (blocked !== 'access denied') throw Error('Reader can be selected for storage');
        } else if (publish) {
            if (await registry.selected(me.publicKey, peer)) throw Error('Unexpected storage grant');
            if (!interrupt) await registry.select(me.publicKey, peer, membership.checkpoint);
        }
        return { epoch: membership.checkpoint.epoch, digest: membership.checkpoint.digest, outcome };
    } finally {
        clearTimeout(timer);
        cache.db.close();
    }
}

async function revoke(peer: string) {
    const cache = await open();
    try {
        const me = await device(cache);
        const registry = browserMembership(cache.db, file, vaultId, me.publicKey, allow);
        const current = await registry.load();
        if (!current) throw Error('Missing membership');
        const revoked = await registry.revoke(me, peer, current.checkpoint);
        const pending = await registry.revocations.pending(peer);
        const queue = cache.stores(file, vaultId, allow, revoked.digest).queue;
        return {
            epoch: revoked.epoch, pending: pending?.epoch, uploads: (await queue.list(vaultId, peer)).length,
            selection: await revisionTest.failure(registry.selected(me.publicKey, peer))
        };
    } finally { cache.db.close(); }
}

async function notice({ peer, secret, publish, stun, interrupt }: PeerOptions & { interrupt: boolean }) {
    const cache = await open();
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 22000);
    try {
        const me = await device(cache);
        const link = {
            transport: interrupt && !publish ? dropReceipt(abort, 'recorded') : trystero,
            identity: me, peer: { key: peer, secret }, signal: abort.signal,
            network: { relays: ['wss://relay.example.org'], stun: [stun] }, current: allow
        };
        const registry = browserMembership(cache.db, file, vaultId, publish ? me.publicKey : peer, allow);
        const op = publish ? deliverRemoval(cache.db, file, vaultId, link) : receiveRemoval(cache.db, file, vaultId, link);
        const result = interrupt ? await revisionTest.failure(op) : await op;
        const pending = publish ? await registry.revocations.pending(peer) : undefined;
        const withdrawn = !publish ? await registry.revocations.withdrawn(me.publicKey) : undefined;
        return { result, pending: !!pending, withdrawn: withdrawn?.epoch, active: !!await registry.load() };
    } finally {
        clearTimeout(timer);
        cache.db.close();
    }
}

async function run({ peer, secret, publish, first, stun, payload }: PeerOptions & {
    first: boolean; payload?: string;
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
        if (!history.length) throw Error('No snapshot after transfer: ' + result);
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

async function exchange({ peer, secret, publish, stun, task, other, interrupt }: PeerOptions & {
    task: 'refresh' | 'introduce'; other?: string; interrupt?: boolean;
}) {
    const cache = await open();
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 22000);
    try {
        const me = await device(cache);
        const owner = publish ? me.publicKey : peer;
        const registry = browserMembership(cache.db, file, vaultId, owner, allow);
        const roster = await registry.load();
        if (!roster) throw Error('Missing membership');
        const link = {
            transport: interrupt && !publish ? dropReceipt(abort, 'introduced') : trystero,
            identity: me, peer: { key: peer, secret }, signal: abort.signal,
            network: { relays: ['wss://relay.example.org'], stun: [stun] }, current: allow
        };
        if (task === 'refresh') {
            return publish ? await offerRefresh(cache.db, file, vaultId, link) :
                await receiveRefresh(cache.db, file, vaultId, link);
        }
        let action: Promise<void>;
        if (publish) {
            if (!other) throw Error('Missing reader');
            action = deliverIntroduction(cache.db, file, link, roster.checkpoint, other);
        } else {
            action = receiveIntroduction(cache.db, file, vaultId, link);
        }
        if (interrupt) return await revisionTest.failure(action);
        await action;
    } finally {
        clearTimeout(timer);
        cache.db.close();
    }
}

// No direct pair, remote identity or route is supplied by the test runner.
// Pick the only reader introduced by the pinned owner on this device.
async function discover({ owner, stun }: { owner: string; stun: string }) {
    const cache = await open();
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 22000);
    try {
        const me = await device(cache);
        const registry = browserMembership(cache.db, file, vaultId, owner, allow);
        const roster = await registry.load();
        if (!roster) throw Error('Missing membership');
        const contacts = browserIntroductions(cache.db, file, roster, allow);
        const peers = await contacts.neighbors(me.publicKey);
        if (peers.length !== 1) throw Error('Expected exactly one introduction');
        const sent: string[] = [];
        const transport: PairTransport = {
            open(route, events) {
                const channel = trystero.open(route, events);
                return {
                    close: () => channel.close(),
                    async send(frame, bytes, beforeDispatch) {
                        if (bytes) throw Error('Unexpected binary transfer');
                        if (frame[0] === 'data') sent.push(frame[3]);
                        await channel.send(frame, bytes, beforeDispatch);
                    }
                };
            }
        };
        const result = await checkPresence(cache.db, file, vaultId, {
            peer: peers[0], ownerKey: owner, transport, identity: me, current: allow,
            network: { relays: ['wss://relay.example.org'], stun: [stun] }, signal: abort.signal
        });
        const matches = await cache.values(IDBKeyRange.only(revisionTest.vaultStateKey(file)));
        return { ...result, sent, grants: matches.length };
    } finally {
        clearTimeout(timer);
        cache.db.close();
    }
}

export const revisionTransfer = {
    initialize, enroll, run, readBack, revoke, notice, exchange, discover,
    device, refreshNetwork, trystero, dropReceipt
};
Object.assign(window, { revisionTransfer });
