import { check, nonce } from '@keewebx/crypto';
import { openNetwork, type NetworkPin, type PrivateNetwork } from '@keewebx/mesh';
import { finishAdmission } from '../network/admission-channel';
import { admissionContact } from '../network/contacts';
import { pairForNetwork } from '../network/pair';
import { browserAdmissions } from '../network/pending';
import { networkStorage } from '../network/storage';
import { revisionTest } from './revision-storage-fixture';
import { revisionTransfer } from './revision-transfer-fixture';

const { open, allow } = revisionTest;
const { initialize, device, trystero, dropReceipt } = revisionTransfer;
const settings = (stun: string) => ({ relays: ['wss://relay.example.org'], stun: [stun] });
const state = { code: '', complete: false, error: '' };
let approval: (() => Promise<void>) | undefined;

async function start(stun: string, invitation?: string) {
    await initialize({ empty: true });
    const cache = await open();
    const identity = await device(cache);
    let admin: PrivateNetwork | undefined;
    if (!invitation) {
        const pin = { adminKey: identity.publicKey, networkId: nonce() };
        admin = await openNetwork(pin, identity, networkStorage(cache.db, pin.networkId), allow, 'create');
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
        const [id] = await records.pending();
        const { pending } = await records.approved(id);
        const attempt = finishAdmission(cache.db, {
            transport: interrupt && !pending.offer ? dropReceipt(cancel, 'installed') : trystero,
            identity, signal: cancel.signal, current: allow, network: settings(stun)
        }, id);
        if (interrupt) return await revisionTest.failure(attempt);
        const pin = await attempt;
        // Retain only the host's trust anchor. Do not persist a test pair or
        // pass a peer identity between pages to simulate a reconnect.
        await cache.edit(store => store.add(pin, 'synthetic-network-pin'));
        const saved = await openNetwork(pin, identity, networkStorage(cache.db, pin.networkId), allow);
        try {
            const { digest, list } = saved.roster;
            const contact = await admissionContact(cache.db, saved, pending.peer.key);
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
        const [pin] = await cache.values(IDBKeyRange.only('synthetic-network-pin')) as NetworkPin[];
        const network = await openNetwork(pin, identity, networkStorage(cache.db, pin.networkId), allow);
        const key = network.roster.list.members.find(m => m.deviceId !== identity.publicKey)?.deviceId;
        check(key, 'missing remote member');
        const offer = identity.publicKey === pin.adminKey;
        const peer = await admissionContact(cache.db, network, key);
        await revisionTransfer.refreshNetwork(network, {
            identity, peer, transport: trystero, network: settings(stun), signal: AbortSignal.timeout(25000), current: allow
        }, offer ? 'offer' : 'request');
        const generation = network.generation;
        if (offer) {
            await network.changeMembers(network.roster.list.members.filter(m => m.deviceId !== key));
            // A later re-admission must obtain its own fresh contact.
            const remaining = await cache.keys();
            check(!remaining.some(k => Array.isArray(k) && k.includes('admission-contact')), 'retained revoked contact');
            await revisionTest.failure(admissionContact(cache.db, network, key));
        }
        network.close();
        return generation;
    } finally { cache.db.close(); }
}

export const networkAdmission = {
    start, state, finish, reconnect, browserAdmissions, initialize, device,
    accept() {
        if (!approval) throw Error('Not the inviter');
        return approval();
    }
};
Object.assign(window, { networkAdmission });
