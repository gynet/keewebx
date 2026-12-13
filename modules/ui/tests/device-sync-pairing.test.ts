import { test, expect } from 'bun:test';
import { catalog, offerId, validName, type CatalogState, type Offer } from '../../vault/src/comp/device-sync/catalog';
import { generateIdentity, identity, nonce } from '../../vault/src/comp/device-sync/identity';
import { newInvitation, pair, route, type Pair } from '../../vault/src/comp/device-sync/pairing';
import { Permissions } from '../../vault/src/comp/device-sync/permissions';
import { connect } from '../../vault/src/comp/device-sync/session';
import { maxBytes, validateNetwork, type PairTransport, type ChannelEvents } from '../../vault/src/comp/device-sync/transport';

const network = { relays: ['wss://example.org'], stun: [] };
const me = () => generateIdentity().then(identity);

function link() {
    const endpoints: ChannelEvents[] = [];
    const queue: { receiver: ChannelEvents; frame: string[]; bytes?: Uint8Array }[] = [];
    const transport: PairTransport = {
        open(_, events) {
            const index = endpoints.push(events) - 1;
            return {
                async send(frame, bytes) {
                    queue.push({ receiver: endpoints[1 - index], frame: [...frame], bytes: bytes?.slice() });
                },
                async close() { events.closed(); }
            };
        }
    };
    async function step() {
        const { receiver, frame, bytes } = queue.shift()!;
        await receiver.message(frame, bytes);
    }
    async function drain() { while (queue.length) await step(); }
    async function handshake() {
        const a = nonce(), b = nonce();
        await endpoints[0].connected(a, b);
        await endpoints[1].connected(b, a);
        await drain();
    }
    return { transport, endpoints, queue, step, drain, handshake };
}

test('malformed, expired and overlong invitations never start discovery', async () => {
    const { transport, endpoints } = link();
    const events = {
        current: () => true, failed() {}, complete() {}, compare() {}, async paired() {}
    };
    const key = await me();
    const [, expiry, secret] = JSON.parse(newInvitation());
    const invite = (...fields: unknown[]) => JSON.stringify(['kwx1', ...fields]);
    for (const invalid of ['{}', '[', 'x'.repeat(256), invite(Date.now() - 1, secret),
        invite(Date.now() + 600000, secret), invite(expiry, 'abc'), invite(expiry, secret, 'extra'),
        JSON.stringify(['kwx2', expiry, secret])]) {
        await expect(pair(transport, key, 'device', network, invalid, events)).rejects.toThrow();
    }
    expect(endpoints).toHaveLength(0);
});

test('pairing, vault sync and catalog rendezvous have independent rooms and secrets', async () => {
    const secret = nonce();
    const a = await route(secret, network, 'pair');
    const b = await route(secret, network, 'sync');
    const c = await route(secret, network, 'catalog');
    expect(new Set([a.room, a.secret, b.room, b.secret, c.room, c.secret, secret]).size).toBe(7);
    expect(await route(secret, network, 'sync')).toEqual(b);
    expect(await route(secret, network, 'catalog')).toEqual(c);
});

async function pairing() {
    const wire = link();
    const keys = await Promise.all([me(), me()]);
    const invite = newInvitation();
    const codes: string[] = [], saved: Pair[] = [], complete: number[] = [], failures: number[] = [];
    const active = [true, true];
    const jobs = [];
    for (const [i, key] of keys.entries()) {
        jobs.push(await pair(wire.transport, key, 'device', network, invite, {
            current: () => active[i],
            compare(code) { codes[i] = code; },
            async paired(peer) { saved[i] = peer; },
            complete() { complete.push(i); },
            failed() { failures.push(i); }
        }));
    }
    await wire.handshake();
    return { wire, keys, invite, jobs, codes, saved, complete, active, failures };
}

test('pair once requires two approvals, fresh secret, matching codes and durable receipts', async () => {
    const { wire, jobs, keys, invite, codes, saved, complete } = await pairing();
    try {
        expect(codes[0]).toMatch(/^[A-F0-9]{10}$/);
        expect(codes[0]).toBe(codes[1]);
        await jobs[0].accept();
        await wire.drain();
        expect(saved).toHaveLength(0);
        await jobs[1].accept();
        await wire.step();
        expect(complete).toHaveLength(0);
        expect(saved[0].key).toBe(keys[1].publicKey);
        expect(saved[1].key).toBe(keys[0].publicKey);
        expect(saved[0].secret).toBe(saved[1].secret);
        expect(invite).not.toContain(saved[0].secret);
        await wire.drain();
        expect(complete.sort()).toEqual([0, 1]);
    } finally { jobs.forEach(job => job.stop()); }
});

test('lock between code display and approval prevents pairing', async () => {
    const { jobs, wire, active, saved, failures } = await pairing();
    try {
        await jobs[1].accept();
        await wire.drain();
        active[0] = false;
        await jobs[0].accept();
        expect(failures).toEqual([0]);
        expect(saved).toHaveLength(0);
    } finally { jobs.forEach(job => job.stop()); }
});

test('permissions do not cross vaults, devices or epochs', () => {
    const permissions = new Permissions();
    const personal = permissions.grant('personal', 'phone', ['send']);
    const work = permissions.grant('work', 'phone', ['receive']);
    const tablet = permissions.grant('personal', 'tablet', ['send']);
    permissions.revoke('personal', 'phone');
    expect(() => personal('send')).toThrow();
    expect(() => work('send')).toThrow();
    work('receive');
    tablet('send');
    permissions.suspend();
    expect(() => work('receive')).toThrow();
    expect(() => tablet('send')).toThrow();
});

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

test('knowing the catalog secret without the pinned key grants no listing', async () => {
    const { wire, owner, guest } = await catalogs(undefined, (await me()).publicKey);
    let listed = false;
    owner.list = async () => { listed = true; return []; };
    await expect(wire.handshake()).rejects.toThrow('peer');
    expect(listed).toBe(false);
    expect(guest.state.ready).toBe(false);
    expect(owner.reads).toEqual([]);
});

test('a pinned peer can retry a declined request and receives only the explicitly approved copy', async () => {
    const { wire, owner, guest, sender, receiver, offer } = await catalogs();
    await wire.handshake();
    expect(guest.state.ready).toBe(true);
    expect(guest.state.available).toEqual([offer]);
    expect(owner.state.available).toEqual([]);
    const [item] = guest.state.available;
    await receiver.request(item);
    await wire.drain();
    expect(guest.state.requested).toBe(item);
    expect(owner.state.incoming).toBe(offer);
    expect(owner.reads).toEqual([]);
    await sender.respond(offer, false);
    await wire.drain();
    expect(owner.state.incoming).toBeUndefined();
    expect(guest.state.requested).toBeUndefined();
    expect(guest.state.declined).toBe(true);
    await receiver.request(item);
    await wire.drain();
    expect(guest.state.declined).toBe(false);
    expect(owner.reads).toEqual([]);
    expect(guest.copies).toEqual([]);
    await sender.respond(offer, true);
    await wire.drain();
    expect(owner.reads).toEqual([offer]);
    expect(owner.state.incoming).toBeUndefined();
    expect(guest.copies).toEqual([{ offer: item, bytes: kdbx() }]);
    expect(guest.state.requested).toBeUndefined();
    expect(guest.copies[0].offer).toBe(item);
});

test('catalog rejects stale offers, duplicate requests and approvals outside the current prompt', async () => {
    const other = { id: nonce(), name: 'Personal' };
    const { wire, owner, guest, sender, receiver, offer } = await catalogs([{ id: nonce(), name: 'Work' }, other]);
    await wire.handshake();
    const [item] = guest.state.available;
    await expect(receiver.request({ ...item })).rejects.toThrow('stale offer');
    await expect(sender.respond(offer, true)).rejects.toThrow('stale approval');
    await receiver.request(item);
    await expect(receiver.request(item)).rejects.toThrow('stale offer');
    await wire.drain();
    await expect(sender.respond(other, true)).rejects.toThrow('stale approval');
    await expect(sender.respond({ ...offer }, true)).rejects.toThrow('stale approval');
    await sender.respond(offer, false);
    await expect(sender.respond(offer, true)).rejects.toThrow('stale approval');
    expect(owner.reads).toEqual([]);
});

test('approval after catalog permission is revoked cannot read the vault', async () => {
    const { wire, owner, guest, sender, receiver, offer } = await catalogs();
    await wire.handshake();
    await receiver.request(guest.state.available[0]);
    await wire.drain();
    owner.current = () => false;
    await expect(sender.respond(offer, true)).rejects.toThrow('inactive');
    expect(owner.reads).toEqual([]);
    expect(wire.queue).toEqual([]);
});

test('revoking catalog access during a read prevents sending the copy', async () => {
    const { wire, owner, guest, sender, receiver, offer } = await catalogs();
    await wire.handshake();
    await receiver.request(guest.state.available[0]);
    await wire.drain();
    let finish!: (bytes: ArrayBuffer) => void;
    owner.read = () => new Promise(resolve => { finish = resolve; });
    const pending = sender.respond(offer, true);
    await expect(sender.respond(offer, false)).rejects.toThrow('stale approval');
    owner.current = () => false;
    finish(kdbx());
    await expect(pending).rejects.toThrow('inactive');
    expect(wire.queue).toEqual([]);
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

test('approval cannot send truncated, malformed or oversized KDBX data', async () => {
    const { wire, owner, guest, sender, receiver, offer } = await catalogs();
    await wire.handshake();
    await receiver.request(guest.state.available[0]);
    await wire.drain();
    const malformed = kdbx();
    new Uint8Array(malformed)[4] = 0;
    for (const [bytes, error] of [[kdbx().slice(0, 11), 'size'], [malformed, 'KDBX'],
        [kdbx(maxBytes + 1), 'size']] as const) {
        owner.read = async () => bytes;
        await expect(sender.respond(offer, true)).rejects.toThrow(error);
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
    expect(host.state.incoming).toBeUndefined();
    expect(host.reads).toEqual([]);
    await expect(send(['copy', id], kdbx())).rejects.toThrow('unsolicited');
    await client.request(host.state.available[0]);
    await expect(send(['copy', nonce()], kdbx())).rejects.toThrow('unsolicited');
    await expect(send(['copy', id, 'extra'], kdbx())).rejects.toThrow('invalid action');
    await expect(send(['copy', id])).rejects.toThrow('copy');
    await expect(send(['copy', id], new ArrayBuffer(12))).rejects.toThrow('KDBX');
    expect(host.copies).toEqual([]);
});

async function session(mismatch?: 'scope' | 'peer') {
    const wire = link();
    const address = await route(nonce(), network, 'sync');
    const keys = await Promise.all([me(), me()]);
    const received: string[][] = [];
    const sessions = keys.map((key, i) => connect(wire.transport, address, key, i && mismatch === 'scope' ? 'work' : 'personal',
        keys[mismatch === 'peer' ? i : 1 - i].publicKey, {
            check() {}, closed() {}, async ready() {},
            async message(fields) { received.push(fields); }
        }));
    await wire.handshake();
    return { wire, sessions, received };
}

test('wrong vault scope and a different pinned peer both reject the handshake', async () => {
    await expect(session('scope')).rejects.toThrow();
    await expect(session('peer')).rejects.toThrow();
});

test('out of order frames, changed metadata and corrupted payloads never reach the host', async () => {
    const { wire, sessions, received } = await session();
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    await sessions[0].send(['offer'], bytes);
    await sessions[0].send(['receipt']);
    const [first, second] = wire.queue;
    await expect(second.receiver.message(second.frame)).rejects.toThrow();
    await expect(first.receiver.message([...first.frame, 'extra'], first.bytes)).rejects.toThrow();
    await expect(first.receiver.message(first.frame, new Uint8Array([4]))).rejects.toThrow();
    expect(received).toEqual([]);
    await wire.drain();
    expect(received).toEqual([['offer'], ['receipt']]);
});

test('new connection rejects an old signed message even with the same device, vault and room', async () => {
    const keys = await Promise.all([me(), me()]);
    const address = await route(nonce(), network, 'sync');
    async function connectAgain() {
        const wire = link();
        const peers = keys.map((key, i) => connect(wire.transport, address, key, 'personal', keys[1 - i].publicKey,
            { check() {}, closed() {}, async ready() {}, async message() {} }));
        await wire.handshake();
        await peers[0].send(['receipt']);
        return wire.queue[0];
    }
    const old = await connectAgain(), current = await connectAgain();
    await expect(current.receiver.message(old.frame)).rejects.toThrow();
});

test('invalid server settings are rejected without falling back to public defaults', () => {
    for (const url of ['stun:.', 'stun:-', 'stun:invalid..name', 'stun:a:0', 'stun:a:65536', 'stun://a', 'turn:a'])
        expect(() => validateNetwork({ ...network, stun: [url] })).toThrow();
    for (const relay of ['wss:a', 'wss://a/#', 'wss://a/ path', 'http://a'])
        expect(() => validateNetwork({ ...network, relays: [relay] })).toThrow();
    expect(() => validateNetwork({ ...network, relays: Array(9).fill('wss://a') })).toThrow();
    expect(validateNetwork({ ...network, stun: ['stun:127.0.0.1:65535'] }).stun).toHaveLength(1);
});
