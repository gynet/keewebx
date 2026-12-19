import { test, expect } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { route } from '@keewebx/p2p/pairing';
import { connect } from '@keewebx/p2p/session';
import { maxBytes, type PairTransport } from '@keewebx/p2p/transport';
import { link, me, network } from '../../p2p/tests/link';
import { catalog, offerId, ownerTag, validName, type CatalogState, type Offer } from '../src/catalog';

test('catalog offer IDs are stable for one pairing and vault only', async () => {
    const peer = { key: (await me()).publicKey, secret: nonce() };
    const root = nonce();
    const id = await offerId(peer, root);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(id).not.toBe(root);
    expect(await offerId(peer, root)).toBe(id);
    expect(await offerId(peer, nonce())).not.toBe(id);
    expect(await offerId({ ...peer, secret: nonce() }, root)).not.toBe(id);
});

test('a fresh pairing with the same owner cannot restore old grants or change a copy into an original', async () => {
    const owner = { key: nonce(), secret: nonce() };
    const root = nonce();
    const id = await offerId(owner, root);
    const fingerprint = await ownerTag(owner, id);
    const pairedAgain = { ...owner, secret: nonce() };
    expect(await offerId(pairedAgain, root)).not.toBe(id);
    expect(await ownerTag(pairedAgain, id)).toBe(fingerprint);
    expect(await ownerTag({ ...owner, key: nonce() }, id)).not.toBe(fingerprint);
    expect(await ownerTag(owner, nonce())).not.toBe(fingerprint);
});

test('catalog names allow Unicode and up to 120 characters but reject paths, controls and bidi overrides', () => {
    for (const name of ['A', 'Café 仕事 🔐', 'x'.repeat(120)]) expect(validName(name)).toBe(true);
    for (const name of ['', '   ', 'x'.repeat(121), '../work', 'a\\b', 'a:b', 'a\0b', 'a\nb', 'a\x7fb',
        'a\u202ab', 'a\u202eb', 'a\u2066b', 'a\u2069b']) expect(validName(name)).toBe(false);
});

function kdbx(length = 13) {
    const bytes = new Uint8Array(length);
    bytes.set([0x03, 0xd9, 0xa2, 0x9a, 0x67, 0xfb, 0x4b, 0xb5, 0, 0, 4, 0, 42]);
    return bytes.buffer;
}

function catalogHost(offers: Offer[] = []) {
    const reads: Offer[] = [], copies: { offer: Offer; bytes: ArrayBuffer }[] = [];
    let state: CatalogState = { available: [], ready: false };
    return {
        reads, copies, get state() { return state; },
        current: () => true,
        async list() { return offers; },
        async read(offer: Offer) { reads.push(offer); return kdbx(); },
        changed(value: CatalogState) { state = value; },
        received(offer: Offer, bytes: ArrayBuffer) { copies.push({ offer, bytes }); },
        closed() {}
    };
}

async function catalogs(offers: Offer[] = [{ id: nonce(), name: 'Work' }], pinnedKey?: string) {
    const wire = link(), secret = nonce();
    const [a, b] = await Promise.all([me(), me()]);
    const owner = catalogHost(offers), guest = catalogHost();
    const sender = await catalog(wire.transport, a, network, { key: pinnedKey ?? b.publicKey, secret }, owner);
    const receiver = await catalog(wire.transport, b, network, { key: a.publicKey, secret }, guest);
    return { wire, owner, guest, sender, receiver, offer: offers[0] };
}

test.each(['enabled', 'legacy'])('catalog negotiates device names without streaming (%s)', async mode => {
    const supported = mode === 'enabled';
    const wire = link(), secret = nonce();
    const transport: PairTransport = {
        open(address, events, mode) {
            const channel = wire.transport.open(address, events, mode);
            return supported ? { ...channel, deviceNames: events.deviceNames } : channel;
        }
    };
    const [browser, node] = await Promise.all([me(), me()]);
    const desktop = catalogHost(), server = catalogHost();
    const browserNames: string[] = [], nodeNames: string[] = [];
    const left = await catalog(transport, browser, network, { key: node.publicKey, secret }, {
        ...desktop, deviceName: 'Old name', named(name) { browserNames.push(name); }
    });
    const right = await catalog(transport, node, network, { key: browser.publicKey, secret }, {
        ...server, deviceName: 'Archive', named(name) { nodeNames.push(name); }
    });
    try {
        await left.rename('Office');
        expect(wire.queue).toEqual([]);
        await wire.handshake();
        expect(desktop.state.ready && server.state.ready).toBe(true);
        expect(left.streaming || right.streaming).toBe(false);
        expect(browserNames).toEqual(supported ? ['Archive'] : []);
        expect(nodeNames).toEqual(supported ? ['Office'] : []);
        await right.rename('Mac mini');
        await wire.drain();
        expect(browserNames).toEqual(supported ? ['Archive', 'Mac mini'] : []);
        expect(desktop.reads.length + server.reads.length).toBe(0);
        left.stop();
        await expect(left.rename('After stop')).rejects.toThrow('inactive');
        expect(wire.queue).toEqual([]);
    } finally { left.stop(); right.stop(); }
});

test('knowing the catalog secret without the pinned key grants no listing', async () => {
    const { wire, owner, guest } = await catalogs(undefined, (await me()).publicKey);
    let listed = false;
    owner.list = async () => { listed = true; return []; };
    await expect(wire.handshake()).rejects.toThrow('peer');
    expect(listed).toBe(false);
    expect(guest.state.ready).toBe(false);
    expect(owner.reads).toEqual([]);
});

test('only a catalog still waiting for its peer may listen through the opposite retry', async () => {
    const { wire, sender, receiver, owner, guest } = await catalogs([]);
    expect(receiver.waitingForPeer).toBe(true);
    wire.endpoints[1].events.negotiating?.();
    expect(receiver.waitingForPeer).toBe(false);
    expect(sender.waitingForPeer).toBe(true);
    expect(guest.state.ready).toBe(false);
    await wire.handshake();
    expect(owner.state.ready && guest.state.ready).toBe(true);
    expect(sender.waitingForPeer).toBe(false);
    expect(receiver.waitingForPeer).toBe(false);
    sender.stop();
    receiver.stop();
});

test('stopping before discovery ends the catalog wait immediately', async () => {
    const { sender, receiver } = await catalogs([]);
    expect(sender.waitingForPeer).toBe(true);
    sender.stop();
    expect(sender.waitingForPeer).toBe(false);
    receiver.stop();
});

test('listing alone sends no bytes and one click gets only the selected encrypted copy', async () => {
    const { wire, owner, guest, receiver, offer } = await catalogs([
        { id: nonce(), name: 'Work' }, { id: nonce(), name: 'Personal' }
    ]);
    await wire.handshake();
    expect(guest.state.ready).toBe(true);
    expect(owner.state.available).toEqual([]);
    expect(owner.reads).toEqual([]);
    expect(guest.copies).toEqual([]);
    const [item] = guest.state.available;
    await expect(receiver.request({ ...item })).rejects.toThrow('stale offer');
    await receiver.request(item);
    expect(guest.state.requested).toBe(item);
    await expect(receiver.request(item)).rejects.toThrow('stale offer');
    await wire.drain();
    expect(owner.reads).toEqual([offer]);
    expect(guest.copies).toEqual([{ offer: item, bytes: kdbx() }]);
    expect(guest.state.requested).toBeUndefined();
    expect(guest.copies[0].offer).toBe(item);
    await receiver.request(item);
    await expect(wire.drain()).rejects.toThrow('not offered');
    expect(owner.reads).toEqual([offer]);
});

test('a request arriving after revocation cannot read the vault', async () => {
    const { wire, owner, guest, receiver } = await catalogs();
    await wire.handshake();
    await receiver.request(guest.state.available[0]);
    owner.current = () => false;
    await expect(wire.drain()).rejects.toThrow('inactive');
    expect(owner.reads).toEqual([]);
    expect(wire.queue).toEqual([]);
});

test('revoking catalog access during a read prevents sending the copy', async () => {
    const { wire, owner, guest, receiver } = await catalogs();
    await wire.handshake();
    await receiver.request(guest.state.available[0]);
    let finish!: (bytes: ArrayBuffer) => void;
    const reading = new Promise<void>(started => {
        owner.read = () => new Promise(resolve => { finish = resolve; started(); });
    });
    const pending = wire.step();
    await reading;
    owner.current = () => false;
    finish(kdbx());
    await expect(pending).rejects.toThrow('inactive');
    expect(wire.queue).toEqual([]);
    expect(guest.copies).toEqual([]);
});

test('canceling a transfer discards a late copy', async () => {
    const { wire, guest, receiver } = await catalogs();
    await wire.handshake();
    await receiver.request(guest.state.available[0]);
    await wire.step();
    receiver.stop();
    await expect(wire.step()).rejects.toThrow('closed');
    expect(guest.copies).toEqual([]);
});

test('invalid, duplicate and oversized local catalogs never become available', async () => {
    const offer = { id: nonce(), name: 'Work' };
    for (const offers of [[{ ...offer, id: 'bad' }], [{ ...offer, name: '../work' }], [offer, { ...offer }],
        Array.from({ length: 129 }, () => ({ ...offer, id: nonce() }))]) {
        const { wire, guest } = await catalogs(offers);
        await expect(wire.handshake()).rejects.toThrow(offers.length > 128 ? 'catalog size' : 'offer');
        expect(guest.state.ready).toBe(false);
    }
});

test('a grant cannot send truncated, malformed or oversized KDBX data', async () => {
    const malformed = kdbx();
    new Uint8Array(malformed)[4] = 0;
    for (const [bytes, error] of [[kdbx().slice(0, 11), 'size'], [malformed, 'KDBX'],
        [kdbx(maxBytes + 1), 'size']] as const) {
        const { wire, owner, guest, receiver } = await catalogs();
        await wire.handshake();
        owner.read = async () => bytes;
        await receiver.request(guest.state.available[0]);
        await expect(wire.drain()).rejects.toThrow(error);
        expect(wire.queue).toEqual([]);
    }
});

// Sign protocol messages that a well-behaved catalog would never send.
async function signedCatalogPeer() {
    const wire = link(), secret = nonce();
    const [a, b] = await Promise.all([me(), me()]);
    const host = catalogHost();
    const client = await catalog(wire.transport, a, network, { key: b.publicKey, secret }, host);
    const peer = connect(wire.transport, await route(secret, network, 'catalog'), b, 'catalog-v1', a.publicKey,
        { check() {}, closed() {}, async ready() {}, async message() {} });
    await wire.handshake();
    async function send(fields: string[], bytes?: ArrayBuffer) {
        await peer.send(fields, bytes);
        await wire.drain();
    }
    return { host, client, send };
}

test('signed malformed or duplicate listings and premature copies are rejected', async () => {
    const { host, send } = await signedCatalogPeer();
    const id = nonce();
    await expect(send(['copy', id], kdbx())).rejects.toThrow('unsolicited copy');
    await expect(send(['offer', 'bad', 'Work'])).rejects.toThrow('offer');
    await expect(send(['offer', id, '../work'])).rejects.toThrow('offer');
    await send(['offer', id, 'Work']);
    await expect(send(['offer', id, 'Other'])).rejects.toThrow('offer');
    expect(host.state.ready).toBe(false);
    expect(host.copies).toEqual([]);
});

test('a signed peer cannot request an unlisted vault or deliver an unsolicited or malformed copy', async () => {
    const { host, client, send } = await signedCatalogPeer();
    const id = nonce();
    await send(['offer', id, 'Work']);
    await send(['listed']);
    await expect(send(['request', id])).rejects.toThrow('not offered');
    expect(host.reads).toEqual([]);
    await expect(send(['copy', id], kdbx())).rejects.toThrow('unsolicited');
    await client.request(host.state.available[0]);
    await expect(send(['copy', nonce()], kdbx())).rejects.toThrow('unsolicited');
    await expect(send(['copy', id, 'extra'], kdbx())).rejects.toThrow('invalid action');
    await expect(send(['copy', id])).rejects.toThrow('copy');
    await expect(send(['copy', id], new ArrayBuffer(12))).rejects.toThrow('KDBX');
    expect(host.copies).toEqual([]);
});
