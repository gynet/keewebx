import { test, expect, spyOn, jest, afterEach } from 'bun:test';
import { catalog, offerId, ownerTag, validName, type CatalogState, type Offer } from '../../vault/src/comp/device-sync/catalog';
import { generateIdentity, identity, nonce } from '../../vault/src/comp/device-sync/identity';
import { pair, route, type Pair, type PairFailure } from '../../vault/src/comp/device-sync/pairing';
import { Permissions } from '../../vault/src/comp/device-sync/permissions';
import { connect } from '../../vault/src/comp/device-sync/session';
import { maxBytes, validateNetwork, type PairTransport, type ChannelEvents, type DiscoveryMode, type Route } from '../../vault/src/comp/device-sync/transport';

const network = { relays: ['wss://example.org'], stun: [] };
const me = () => generateIdentity().then(identity);

afterEach(() => { jest.useRealTimers(); });
async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve(); }

function link() {
    const endpoints: { events: ChannelEvents; address: Route; mode?: DiscoveryMode; leaving?: Promise<void>; closed: boolean }[] = [];
    const queue: { receiver: ChannelEvents; frame: string[]; bytes?: Uint8Array }[] = [];
    const transport: PairTransport = {
        open(address, events, mode) {
            const entry: typeof endpoints[number] = { events, address, mode, closed: false };
            endpoints.push(entry);
            return {
                async send(frame, bytes) {
                    const other = endpoints.find(e => e !== entry && !e.closed && e.address.room === address.room);
                    if (entry.closed || !other) throw Error('disconnected');
                    queue.push({ receiver: other.events, frame: [...frame], bytes: bytes?.slice() });
                },
                async close() { entry.closed = true; events.closed(); return entry.leaving; }
            };
        }
    };
    async function step() {
        const { receiver, frame, bytes } = queue.shift()!;
        await receiver.message(frame, bytes);
    }
    async function drain() { while (queue.length) await step(); }
    async function handshake(scanner = endpoints.at(-1)!) {
        const a = nonce(), b = nonce();
        const issuer = endpoints.find(e => e !== scanner && !e.closed && e.address.room === scanner.address.room)!;
        expect(issuer.address).toEqual(scanner.address);
        await issuer.events.connected(a, b);
        await scanner.events.connected(b, a);
        await drain();
    }
    return { transport, endpoints, queue, step, drain, handshake };
}

test('malformed, expired and overlong invitations never start discovery', async () => {
    const { transport, endpoints } = link();
    const events = {
        current: () => true, invite() {}, failed() {}, complete() {}, compare() {}, async paired() {}
    };
    const key = await me();
    const expiry = Date.now() + 120000, secret = nonce(), issuer = nonce();
    const invite = (...fields: unknown[]) => JSON.stringify(['kwx2', ...fields]);
    for (const invalid of ['', '{}', '[', 'x'.repeat(256), invite(Date.now() - 1, secret, issuer),
        invite(Date.now() + 660000, secret, issuer), invite(expiry, 'abc', issuer), invite(expiry, secret, 'bad'),
        invite(expiry, secret, issuer, 'extra'), invite(expiry, secret), JSON.stringify(['kwx1', expiry, secret])]) {
        await expect(pair(transport, key, 'device', network, invalid, events)).rejects.toThrow();
    }
    expect(endpoints).toHaveLength(0);
});

test('an issued invitation has a ten-minute lifetime', async () => {
    const { transport } = link();
    const identity = await me();
    let expiry = 0;
    const before = Date.now();
    const job = await pair(transport, identity, 'device', network, undefined, {
        current: () => true, invite(text) { expiry = JSON.parse(text)[1]; },
        failed() {}, complete() {}, compare() {}, async paired() {}
    });
    job.stop();
    expect(expiry).toBeGreaterThanOrEqual(before + 600000);
    expect(expiry).toBeLessThanOrEqual(Date.now() + 600000);
});

test('pairing, vault sync, catalog and notices have independent rooms and secrets', async () => {
    const secret = nonce();
    const a = await route(secret, network, 'pair');
    const b = await route(secret, network, 'sync');
    const c = await route(secret, network, 'catalog');
    const d = await route(secret, network, 'notice');
    expect(new Set([a.room, a.secret, b.room, b.secret, c.room, c.secret, d.room, d.secret, secret]).size).toBe(9);
    expect(await route(secret, network, 'sync')).toEqual(b);
    expect(await route(secret, network, 'catalog')).toEqual(c);
});

async function pendingPairing() {
    const wire = link();
    const keys = await Promise.all([me(), me()]);
    let invite = '';
    const codes: string[] = [], saved: Pair[] = [], complete: number[] = [], failures: number[] = [];
    const active = [true, true], retries: number[] = [], reasons: (PairFailure | undefined)[] = [];
    const jobs = [];
    for (const [i, key] of keys.entries()) {
        jobs.push(await pair(wire.transport, key, 'device', network, i ? invite : undefined, {
            invite(text) { expect(i).toBe(0); invite = text; },
            current: () => active[i],
            compare(code) { codes[i] = code; },
            async paired(peer) { saved[i] = peer; },
            complete() { complete.push(i); },
            retrying() { retries.push(i); },
            failed(reason) { failures.push(i); reasons.push(reason); }
        }));
    }
    return { wire, keys, invite, jobs, codes, saved, complete, active, failures, retries, reasons };
}

async function pairing() {
    const pending = await pendingPairing();
    await pending.wire.handshake();
    return pending;
}

test('only the issuer confirms matching codes, then both devices persist a fresh secret and exchange receipts', async () => {
    const { wire, jobs, keys, invite, codes, saved, complete } = await pairing();
    try {
        expect(codes[0]).toMatch(/^[A-F0-9]{10}$/);
        expect(codes[0]).toBe(codes[1]);
        expect(invite).not.toContain(keys[0].publicKey);
        expect(jobs[1].accept).toBeUndefined();
        expect(saved).toHaveLength(0);
        await jobs[0].accept!();
        expect(saved).toHaveLength(0);
        await wire.step();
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

test('silent scanner retries once in the issuer’s passive room and still needs matching codes and approval', async () => {
    jest.useFakeTimers();
    const { wire, invite, jobs, codes, saved, retries, failures, complete } = await pendingPairing();
    const [issuer, listener, scanner] = wire.endpoints;
    expect(listener.mode).toBe('passive');
    expect(listener.address).toEqual(await route(JSON.parse(invite)[2], network, 'pair-retry'));
    expect(listener.address.room).not.toBe(issuer.address.room);
    expect(listener.address.secret).not.toBe(issuer.address.secret);
    jest.advanceTimersByTime(25000);
    await settle();
    expect(retries).toEqual([1]);
    expect(scanner.closed).toBe(true);
    expect(issuer.closed).toBe(false);
    const retry = wire.endpoints[3];
    expect(retry.mode).toBe('bundled');
    scanner.events.unreachable!('relay');
    scanner.events.closed();
    await expect(scanner.events.connected(nonce(), nonce())).rejects.toThrow('closed');
    await wire.handshake();
    expect(issuer.closed).toBe(true);
    expect(codes[0]).toMatch(/^[A-F0-9]{10}$/);
    expect(codes[0]).toBe(codes[1]);
    retry.events.unreachable!('peer');
    listener.events.unreachable!('relay');
    jest.advanceTimersByTime(90000);
    expect(retries).toEqual([1]);
    expect(failures).toEqual([]);
    expect(saved).toEqual([]);
    expect(jobs[1].accept).toBeUndefined();
    await jobs[0].accept!();
    await wire.drain();
    expect(complete.sort()).toEqual([0, 1]);
    expect(wire.endpoints.every(e => e.closed)).toBe(true);
});

test('peer failure on both sides promotes the existing listener and never starts a third attempt', async () => {
    jest.useFakeTimers();
    const { wire, retries, failures, reasons } = await pendingPairing();
    const [issuer, listener, scanner] = wire.endpoints;
    scanner.events.unreachable!('peer');
    issuer.events.unreachable!('peer');
    await settle();
    expect(listener.closed).toBe(false);
    expect(wire.endpoints[3].address).toEqual(listener.address);
    expect(retries).toEqual([1, 0]);
    issuer.events.unreachable!('relay');
    wire.endpoints[3].events.unreachable!('relay');
    listener.events.unreachable!('peer');
    jest.advanceTimersByTime(600000);
    expect(failures).toEqual([1, 0]);
    expect(reasons).toEqual(['relay', 'peer']);
    expect(wire.endpoints).toHaveLength(4);
    expect(wire.endpoints.every(e => e.closed)).toBe(true);
});

test('issuer recovery preserves the primary room for a scanner that never lost its connection', async () => {
    const { wire, jobs, codes, complete, retries, failures } = await pendingPairing();
    try {
        const [issuer, , scanner] = wire.endpoints;
        issuer.events.unreachable!('relay');
        await settle();
        await wire.handshake(scanner);
        expect(codes[0]).toHaveLength(10);
        expect(codes[0]).toEqual(codes[1]);
        expect(retries).toEqual([]);
        await jobs[0].accept!();
        await wire.drain();
        expect(complete.sort()).toEqual([0, 1]);
        expect(failures).toEqual([]);
    } finally { jobs.forEach(job => job.stop()); }
});

test('a second failed renewal stops both issuer subscriptions and reports the relay failure', async () => {
    const { wire, jobs, retries, reasons } = await pendingPairing();
    try {
        wire.endpoints[0].events.unreachable!('relay');
        await settle();
        wire.endpoints[3].events.unreachable!('relay');
        await settle();
        expect(wire.endpoints).toHaveLength(5);
        expect(wire.endpoints.filter(e => !e.closed)).toEqual([wire.endpoints[2]]);
        expect(retries).toEqual([]);
        expect(reasons).toEqual(['relay']);
    } finally { jobs.forEach(job => job.stop()); }
});

test('late discovery allows time for ICE and a silent retry retains the direct connection diagnosis', async () => {
    jest.useFakeTimers();
    const { wire, jobs, retries, reasons } = await pendingPairing();
    try {
        const scanner = wire.endpoints[2].events;
        jest.advanceTimersByTime(11000);
        scanner.negotiating!();
        jest.advanceTimersByTime(24999);
        scanner.negotiating!();
        expect(retries).toEqual([]);
        jest.advanceTimersByTime(1);
        await settle();
        expect(retries).toEqual([1]);
        jest.advanceTimersByTime(45000);
        expect(reasons).toEqual(['peer']);
    } finally { jobs.forEach(job => job.stop()); }
});

test('relay failure renews discovery without shortening or extending the issuer’s ten-minute QR window', async () => {
    jest.useFakeTimers();
    const { wire, retries, failures, reasons, invite } = await pendingPairing();
    const [issuer, listener, scanner] = wire.endpoints;
    let release!: () => void;
    listener.leaving = new Promise(resolve => { release = resolve; });
    issuer.events.unreachable!('relay');
    listener.events.unreachable!('relay');
    expect(listener.closed).toBe(true);
    await settle();
    expect(wire.endpoints).toHaveLength(3);
    release();
    await settle();
    expect(wire.endpoints[3].address).toEqual(issuer.address);
    expect(wire.endpoints[3].mode).toBeUndefined();
    expect(wire.endpoints[4].address).toEqual(listener.address);
    expect(wire.endpoints[4].mode).toBe('passive');
    scanner.events.unreachable!('relay');
    await settle();
    expect(wire.endpoints[5].address).toEqual(listener.address);
    jest.advanceTimersByTime(45000);
    expect(retries).toEqual([1]);
    expect(failures).toEqual([1]);
    expect(reasons).toEqual(['timeout']);
    jest.advanceTimersByTime(JSON.parse(invite)[1] - Date.now() - 1);
    expect(failures).toEqual([1]);
    jest.advanceTimersByTime(1);
    expect(reasons).toEqual(['timeout', 'expired']);
    expect(wire.endpoints.every(e => e.closed)).toBe(true);
});

test('a passive relay failure cannot interrupt working primary discovery or a later handshake', async () => {
    const { wire, retries, codes, jobs, failures } = await pendingPairing();
    try {
        const [issuer, listener] = wire.endpoints;
        listener.events.unreachable!('relay');
        expect(issuer.closed).toBe(false);
        await wire.handshake();
        listener.events.unreachable!('peer');
        issuer.events.unreachable!('relay');
        expect(codes[0]).toBe(codes[1]);
        expect(codes[0]).toHaveLength(10);
        expect(retries).toEqual([]);
        expect(failures).toEqual([]);
    } finally { jobs.forEach(job => job.stop()); }
});

test('cancel during leave cannot resurrect the old invitation or reopen a room', async () => {
    jest.useFakeTimers();
    const { wire, jobs, failures } = await pendingPairing();
    const [issuer, listener] = wire.endpoints;
    let release!: () => void;
    listener.leaving = new Promise(resolve => { release = resolve; });
    issuer.events.unreachable!('relay');
    jobs.forEach(job => job.stop());
    release();
    await settle();
    jest.advanceTimersByTime(600000);
    expect(wire.endpoints).toHaveLength(3);
    expect(failures).toEqual([]);
});

test('cancellation, invalidation and expiry cannot restart discovery', async () => {
    jest.useFakeTimers();
    const { jobs, wire, retries, active } = await pendingPairing();
    jobs[0].stop();
    wire.endpoints[0].events.unreachable!('relay');
    active[1] = false;
    jest.advanceTimersByTime(600000);
    expect(retries).toEqual([]);
    expect(wire.endpoints.every(e => e.closed)).toBe(true);

    const expiring = await pendingPairing();
    const clock = spyOn(Date, 'now').mockReturnValue(JSON.parse(expiring.invite)[1]);
    try {
        expiring.wire.endpoints[2].events.unreachable!('peer');
        expect(expiring.reasons).toEqual(['expired']);
        expect(expiring.retries).toEqual([]);
    } finally { clock.mockRestore(); expiring.jobs[0].stop(); }
});

test('once hello starts, discovery errors cannot replace the channel and a silent handshake fails closed', async () => {
    jest.useFakeTimers();
    const { wire, retries, reasons, jobs } = await pendingPairing();
    const scanner = wire.endpoints[2].events;
    await scanner.connected(nonce(), nonce());
    scanner.unreachable!('peer');
    scanner.unreachable!('relay');
    jest.advanceTimersByTime(70000);
    expect(retries).toEqual([]);
    expect(reasons).toEqual(['timeout']);
    jobs[0].stop();
});

test('an invitation expiring while the codes are displayed cannot be approved', async () => {
    const { jobs, wire, codes, invite, saved, failures } = await pairing();
    const clock = spyOn(Date, 'now').mockReturnValue(JSON.parse(invite)[1]);
    try {
        expect(codes[0]).toBe(codes[1]);
        await jobs[0].accept!();
        await wire.drain();
        expect(failures).toEqual([0]);
        expect(saved).toHaveLength(0);
    } finally {
        clock.mockRestore();
        jobs.forEach(job => job.stop());
    }
});

test('lock between code display and approval prevents pairing', async () => {
    const { jobs, wire, active, saved, failures } = await pairing();
    try {
        active[0] = false;
        await jobs[0].accept!();
        await wire.drain();
        expect(failures).toEqual([0]);
        expect(saved).toHaveLength(0);
    } finally { jobs.forEach(job => job.stop()); }
});

test('a scanner that locks before the issuer confirms cannot join', async () => {
    const { jobs, wire, active, saved } = await pairing();
    try {
        active[1] = false;
        await jobs[0].accept!();
        await expect(wire.drain()).rejects.toThrow('expired');
        expect(saved).toEqual([]);
    } finally { jobs.forEach(job => job.stop()); }
});

test('a copied invitation cannot pair two scanners without its issuer', async () => {
    const { jobs, invite } = await pairing();
    jobs.forEach(job => job.stop());
    const wire = link();
    const events = {
        current: () => true, invite() {}, failed() {}, complete() {},
        compare() { throw Error('wrong peer shown'); }, async paired() { throw Error('wrong peer saved'); }
    };
    const a = await pair(wire.transport, await me(), 'device', network, invite, events);
    const b = await pair(wire.transport, await me(), 'device', network, invite, events);
    try {
        await expect(wire.handshake()).rejects.toThrow('issuer');
        await expect(wire.drain()).rejects.toThrow('issuer');
    } finally { a.stop(); b.stop(); }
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

test('knowing the catalog secret without the pinned key grants no listing', async () => {
    const { wire, owner, guest } = await catalogs(undefined, (await me()).publicKey);
    let listed = false;
    owner.list = async () => { listed = true; return []; };
    await expect(wire.handshake()).rejects.toThrow('peer');
    expect(listed).toBe(false);
    expect(guest.state.ready).toBe(false);
    expect(owner.reads).toEqual([]);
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
