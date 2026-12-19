import { check, generateDiscoveryKeys, generateIdentity, type Identity } from '@keewebx/crypto';
import type { PairTransport } from '@keewebx/p2p';
import { defaultNetwork } from '../services';
import { deviceKey } from '../records';
import { networkContact } from '../network/contacts';
import { networkSession } from '../network/host';
import { browserAdmissions } from '../network/pending';
import { reconcileMembers } from '../network/roster-channel';
import { bindProfile, profileKey, readProfile } from '../network/trust';
import { revisionTest } from './revision-storage-fixture';
import { revisionTransfer } from './revision-transfer-fixture';

const { open, allow } = revisionTest;
const { initialize, device, trystero, dropReceipt } = revisionTransfer;
const state = { code: '', complete: false, error: '' };
let approval: (() => Promise<void>) | undefined;

type Discovery = string | { live: true };

function manage(db: IDBDatabase, identity: Identity, stun: Discovery, interrupt = false, transport = trystero) {
    check(typeof stun === 'string' || stun?.live === true, 'missing discovery settings');
    const cancel = new AbortController();
    const host = networkSession(db, {
        identity, allowed: () => true, transport: interrupt ? dropReceipt(cancel, 'installed') : transport,
        network: typeof stun === 'string' ? { relays: ['wss://relay.example.org'], stun: [stun] } : defaultNetwork()
    });
    cancel.signal.addEventListener('abort', host.close);
    const timer = setTimeout(host.close, 25000);
    host.signal.addEventListener('abort', () => clearTimeout(timer));
    return host;
}

async function start(stun: Discovery, invitation?: string) {
    const cache = await open();
    if (!(await cache.keys(IDBKeyRange.only(deviceKey()))).length) await initialize({ empty: true });
    const host = manage(cache.db, await device(cache), stun);
    function close() {
        host.close();
        cache.db.close();
    }
    let text = '';
    try {
        const task = await host.pair(invitation, {
            invite(value) { text = value; },
            compare(code) { state.code = code; },
            complete() { state.complete = true; close(); },
            failed(reason) { state.error = reason ?? 'interrupted'; close(); }
        });
        approval = task.accept;
        return text;
    } catch (error) { close(); throw error; }
}

async function finish(stun: Discovery, interrupt: boolean) {
    const cache = await open();
    const identity = await device(cache);
    const host = manage(cache.db, identity, stun, interrupt);
    try {
        const ids = await host.pending();
        check(ids.length === 1, 'ambiguous admission');
        const [id] = ids;
        const { pending } = await browserAdmissions(cache.db, identity.publicKey, allow).approved(id);
        const attempt = host.finish(id);
        if (interrupt) return await revisionTest.failure(attempt);
        const saved = await attempt;
        const { digest, list } = saved.roster;
        const contact = await networkContact(cache.db, saved, pending.peer.key);
        check(contact.secret !== pending.peer.secret, 'pairing key reused');
        return {
            generation: saved.generation, epoch: list.epoch, count: list.members.length, shares: saved.shares.length,
            digest, privateValues: [list.networkId, list.adminKey, identity.publicKey, pending.peer.secret, contact.secret, digest]
        };
    } finally { host.close(); cache.db.close(); }
}

async function reconnect(stun: string) {
    const cache = await open();
    const identity = await device(cache);
    const host = manage(cache.db, identity, stun);
    try {
        check(!(await host.pending()).length, 'unexpired pairing');
        const network = await host.open();
        check(network, 'missing network');
        const key = network.roster.list.members.find(m => m.deviceId !== identity.publicKey)?.deviceId;
        check(key, 'missing remote member');
        const offer = identity.publicKey === network.roster.list.adminKey;
        await host.reconcile(key, offer ? 'offer' : 'request');
        const generation = network.generation;
        if (offer) {
            await network.changeMembers(network.roster.list.members.filter(m => m.deviceId !== key));
            const remaining = await cache.keys();
            check(!remaining.some(k => Array.isArray(k) && k.includes('admission-contact')), 'retained revoked contact');
            await revisionTest.failure(networkContact(cache.db, network, key));
        }
        return generation;
    } finally { host.close(); cache.db.close(); }
}

// Remove even unexpired temporary pairings before testing direct discovery.
async function retire() {
    const cache = await open();
    const host = manage(cache.db, await device(cache), '');
    try {
        for (const id of await host.pending()) await host.discard(id);
    } finally { host.close(); cache.db.close(); }
}

async function advance(rounds: number) {
    const cache = await open();
    const host = manage(cache.db, await device(cache), '');
    try {
        const admin = await host.open();
        check(admin, 'missing network');
        const original = admin.roster.list.members;
        for (let i = 0; i < rounds; i++) {
            const proof = await revisionTest.proveNetworkMember(admin.roster.list, await revisionTest.signer(),
                admin.roster.list.epoch + 1);
            await admin.changeMembers([...original, proof]);
            await admin.changeMembers(original);
        }
        return admin.roster.digest;
    } finally { host.close(); cache.db.close(); }
}

async function reconcile(stun: string, joined: number, action: 'offer' | 'request' | 'remove' | 'recover',
    interrupt = false) {
    const cache = await open();
    const host = manage(cache.db, await device(cache), stun, interrupt);
    try {
        check(!(await host.pending()).length, 'unexpected temporary pairing');
        const network = await host.open();
        check(network, 'missing network');
        const peer = network.roster.list.members.find(member => member.joined === joined)?.deviceId;
        check(peer, 'unknown peer');
        const before = network.generation;
        if (action === 'remove') {
            await network.changeMembers(network.roster.list.members.filter(m => m.deviceId !== peer));
        } else {
            await host.reconcile(peer, action);
        }
        const { list, digest } = network.roster;
        return { epoch: list.epoch, count: list.members.length, writes: network.generation - before,
            generation: network.generation, digest };
    } finally { host.close(); cache.db.close(); }
}

// Count only control frames and record counts. No access to application files.
async function catalog(stun: Discovery, joined: number, action: 'publish' | 'replace' | 'exchange' | 'interrupt') {
    const cache = await open();
    const frames: string[] = [];
    const connections: string[] = [];
    let sent = 0;
    const cancel = new AbortController();
    const transport: PairTransport = {
        open(route, events, mode) {
            check(!frames.length, 'cannot restart a catalog after sending data');
            connections.push(mode ?? 'initial');
            const channel = trystero.open(route, events, mode);
            return {
                close: () => channel.close(),
                async send(frame, bytes, beforeDispatch) {
                    if (frame[0] === 'data') {
                        frames.push(frame[3]);
                        if (frame[3] === 'events') sent += JSON.parse(new TextDecoder().decode(bytes)).length;
                        if (action === 'interrupt' && frame[3] === 'confirmed') return cancel.abort();
                    }
                    return channel.send(frame, bytes, beforeDispatch);
                }
            };
        }
    };
    const host = manage(cache.db, await device(cache), stun, false, transport);
    cancel.signal.addEventListener('abort', host.close);
    try {
        const network = await host.open();
        check(network, 'missing network');
        const before = network.generation;
        if (action === 'publish') {
            await network.publish(revisionTest.nonce(), revisionTest.nonce());
            await network.publish(revisionTest.nonce(), revisionTest.nonce());
        } else if (action === 'replace') {
            const share = network.shares.find(item => item.originalOwner === network.deviceId);
            check(share, 'missing share');
            await network.stop(share);
            await network.publish(share.vaultId, share.initialRevisionId);
        } else {
            const peer = network.roster.list.members.find(member => member.joined === joined);
            check(peer, 'missing peer');
            await host.catalog(peer.deviceId);
        }
        return { frames, sent, connections, writes: network.generation - before,
            ids: network.shares.map(item => item.shareId), owners: network.shares.map(item => item.originalOwner) };
    } finally { host.close(); cache.db.close(); }
}

// A real browser database with no relay traffic. Count discovery listeners
// to distinguish opening an existing profile from issuing an invitation.
async function localProfile(existing = false) {
    if (!existing) await initialize({ empty: true });
    const cache = await open();
    const identity = await device(cache);
    const activity = { opened: 0, closed: 0 };
    const session = () => networkSession(cache.db, {
        identity, allowed: () => true,
        network: { relays: ['wss://relay.example.org'], stun: [] },
        transport: {
            open() {
                activity.opened++;
                return { async send() {}, async close() { activity.closed++; } };
            }
        }
    });
    const events = { invite: allow, compare: allow, complete: allow, failed: allow };
    async function create() {
        const host = session();
        try { await host.pair(undefined, events); }
        finally { host.close(); }
    }
    return { cache, identity, activity, session, events, create };
}

export const networkAdmission = {
    catalog, localProfile, bindProfile, readProfile, generateIdentity,
    retire, reconcile, advance, generateDiscoveryKeys, networkContact, reconcileMembers,
    start, state, finish, reconnect, browserAdmissions, initialize, device, networkSession, profileKey, deviceKey,
    accept() {
        if (!approval) throw Error('Not the inviter');
        return approval();
    }
};
Object.assign(window, { networkAdmission });
