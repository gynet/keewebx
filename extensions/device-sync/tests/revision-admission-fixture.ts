import { check, generateDiscoveryKeys, nonce } from '@keewebx/crypto';
import { openNetwork, type NetworkPin, type PrivateNetwork } from '@keewebx/mesh';
import { finishAdmission } from '../network/admission-channel';
import { networkContact } from '../network/contacts';
import { pairForNetwork } from '../network/pair';
import { browserAdmissions } from '../network/pending';
import { reconcileMembers } from '../network/roster-channel';
import { networkStorage } from '../network/storage';
import { revisionTest } from './revision-storage-fixture';
import { revisionTransfer } from './revision-transfer-fixture';

const { open, allow } = revisionTest;
const { initialize, device, trystero, dropReceipt } = revisionTransfer;
const settings = (stun: string) => ({ relays: ['wss://relay.example.org'], stun: [stun] });
const state = { code: '', complete: false, error: '' };
let approval: (() => Promise<void>) | undefined;

async function savedPin(cache: Awaited<ReturnType<typeof open>>) {
    const [pin] = await cache.values(IDBKeyRange.only('synthetic-network-pin')) as NetworkPin[];
    return pin;
}

async function start(stun: string, invitation?: string) {
    const cache = await open();
    const previous = await savedPin(cache);
    if (!previous) await initialize({ empty: true });
    const identity = await device(cache);
    let admin: PrivateNetwork | undefined;
    if (!invitation) {
        const pin = previous ?? { adminKey: identity.publicKey, networkId: nonce() };
        admin = await openNetwork(pin, identity, networkStorage(cache.db, pin.networkId), allow,
            previous ? undefined : 'create');
    }
    function close() {
        admin?.close();
        cache.db.close();
    }
    let text = '';
    const task = await pairForNetwork(cache.db, trystero, identity, settings(stun),
        admin ? { network: admin } : { invitation: invitation! }, 'member', {
            current: () => true,
            invite(value) { text = value; },
            compare(code) { state.code = code; },
            complete() { state.complete = true; close(); },
            failed(reason) { state.error = reason ?? 'interrupted'; close(); }
        });
    approval = task.accept;
    return text;
}

async function finish(stun: string, interrupt: boolean) {
    const cache = await open();
    const cancel = new AbortController();
    const timer = setTimeout(() => cancel.abort(), 25000);
    try {
        const identity = await device(cache);
        const records = browserAdmissions(cache.db, identity.publicKey, allow);
        const ids = await records.pending();
        check(ids.length === 1, 'ambiguous admission');
        const [id] = ids;
        const { pending } = await records.approved(id);
        const attempt = finishAdmission(cache.db, {
            transport: interrupt && !pending.offer ? dropReceipt(cancel, 'installed') : trystero,
            identity, signal: cancel.signal, current: allow, network: settings(stun)
        }, id);
        if (interrupt) return await revisionTest.failure(attempt);
        const pin = await attempt;
        // Retain only the host's trust anchor. Do not persist a test pair or
        // pass a peer identity between pages to simulate a reconnect.
        await cache.edit(store => store.put(pin, 'synthetic-network-pin'));
        const saved = await openNetwork(pin, identity, networkStorage(cache.db, pin.networkId), allow);
        try {
            const { digest, list } = saved.roster;
            const contact = await networkContact(cache.db, saved, pending.peer.key);
            check(contact.secret !== pending.peer.secret, 'pairing key reused');
            return {
                generation: saved.generation, epoch: list.epoch, count: list.members.length, shares: saved.shares.length,
                digest, privateValues: [pin.networkId, pin.adminKey, identity.publicKey, pending.peer.secret, contact.secret, digest]
            };
        } finally { saved.close(); }
    } finally {
        clearTimeout(timer);
        cache.db.close();
    }
}

async function reconnect(stun: string) {
    const cache = await open();
    try {
        const identity = await device(cache);
        const records = browserAdmissions(cache.db, identity.publicKey, allow);
        check(!(await records.pending()).length, 'unexpired pairing');
        const pin = await savedPin(cache);
        const network = await openNetwork(pin, identity, networkStorage(cache.db, pin.networkId), allow);
        const key = network.roster.list.members.find(m => m.deviceId !== identity.publicKey)?.deviceId;
        check(key, 'missing remote member');
        const offer = identity.publicKey === pin.adminKey;
        const peer = await networkContact(cache.db, network, key);
        await revisionTransfer.refreshNetwork(network, {
            identity, peer, transport: trystero, network: settings(stun), signal: AbortSignal.timeout(25000), current: allow
        }, offer ? 'offer' : 'request');
        const generation = network.generation;
        if (offer) {
            await network.changeMembers(network.roster.list.members.filter(m => m.deviceId !== key));
            // A later re-admission must obtain its own fresh contact.
            const remaining = await cache.keys();
            check(!remaining.some(k => Array.isArray(k) && k.includes('admission-contact')), 'retained revoked contact');
            await revisionTest.failure(networkContact(cache.db, network, key));
        }
        network.close();
        return generation;
    } finally { cache.db.close(); }
}

// Called after both sides completed. Later connections must work without
// the invitation, the temporary pairing or any test-provided peer keys.
async function retire() {
    const cache = await open();
    try {
        const records = browserAdmissions(cache.db, (await device(cache)).publicKey, allow);
        for (const id of await records.pending()) await records.discard(id);
    } finally { cache.db.close(); }
}

// Exercise real additions and removals without keeping the temporary profiles.
async function advance(rounds: number) {
    const cache = await open();
    try {
        const pin = await savedPin(cache);
        const admin = await openNetwork(pin, await device(cache), networkStorage(cache.db, pin.networkId), allow);
        try {
            const original = admin.roster.list.members;
            for (let i = 0; i < rounds; i++) {
                const proof = await revisionTest.proveNetworkMember(pin, await revisionTest.signer(), admin.roster.list.epoch + 1);
                await admin.changeMembers([...original, proof]);
                await admin.changeMembers(original);
            }
            return admin.roster.digest;
        } finally { admin.close(); }
    } finally { cache.db.close(); }
}

async function reconcile(stun: string, joined: number, action: 'offer' | 'request' | 'remove' | 'recover',
    interrupt = false) {
    const cache = await open();
    const cancel = new AbortController();
    const timer = setTimeout(() => cancel.abort(), 25000);
    try {
        const pin = await savedPin(cache);
        const identity = await device(cache);
        const records = browserAdmissions(cache.db, identity.publicKey, allow);
        check(!(await records.pending()).length, 'unexpected temporary pairing');
        const network = await openNetwork(pin, identity, networkStorage(cache.db, pin.networkId), allow);
        try {
            const peer = network.roster.list.members.find(member => member.joined === joined)?.deviceId;
            check(peer, 'unknown peer');
            const before = network.generation;
            if (action === 'remove') {
                await network.changeMembers(network.roster.list.members.filter(m => m.deviceId !== peer));
            } else {
                await reconcileMembers(cache.db, network, {
                    identity, transport: interrupt ? dropReceipt(cancel, 'installed') : trystero,
                    network: settings(stun), signal: cancel.signal, current: allow
                }, peer, action);
            }
            const { list, digest } = network.roster;
            return { epoch: list.epoch, count: list.members.length, writes: network.generation - before,
                generation: network.generation, digest };
        } finally { network.close(); }
    } finally { clearTimeout(timer); cache.db.close(); }
}

export const networkAdmission = {
    retire, reconcile, advance, generateDiscoveryKeys, networkContact, reconcileMembers,
    start, state, finish, reconnect, browserAdmissions, initialize, device,
    accept() {
        if (!approval) throw Error('Not the inviter');
        return approval();
    }
};
Object.assign(window, { networkAdmission });
