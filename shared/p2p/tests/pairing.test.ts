import { test, expect, spyOn } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { pair, route, type Pair, type PairFailure } from '../src/pairing';
import { connect, type Session } from '../src/session';
import { createTurnGrant, validateNetwork, type Network, type PairTransport, type ChannelEvents } from '../src/transport';
import { link, me, network } from './link';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';

async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve(); }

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

async function pendingPairing(config: Network = network, roles: ('browser' | 'headless' | undefined)[] = [],
    names: (string | undefined)[] = []) {
    const wire = link();
    const labels: (string | undefined)[] = [], proposals: (string | undefined)[] = [];
    const transport: PairTransport = {
        open(address, events, mode) {
            const channel = wire.transport.open(address, events, mode);
            const supports = (feature: 'liveCatalog' | 'deviceNames') => wire.endpoints.some(other =>
                !other.closed && other.address.room === address.room && other.events !== events && other.events[feature]);
            return {
                ...channel,
                get liveCatalog() { return supports('liveCatalog'); },
                get deviceNames() { return supports('deviceNames'); }
            };
        }
    };
    const keys = await Promise.all([me(), me()]);
    let invite = '';
    const codes: string[] = [], saved: Pair[] = [], complete: number[] = [], failures: number[] = [];
    const active = [true, true], retries: number[] = [], reasons: (PairFailure | undefined)[] = [];
    const jobs = [];
    for (const [i, key] of keys.entries()) {
        jobs.push(await pair(transport, key, 'device', config, i ? invite : undefined, {
            role: roles[i], deviceName: names[i],
            invite(text) { expect(i).toBe(0); invite = text; },
            current: () => active[i],
            compare(code) { codes[i] = code; },
            async paired(peer, kind, name) { saved[i] = peer; labels[i] = kind; proposals[i] = name; },
            complete() { complete.push(i); },
            retrying() { retries.push(i); },
            failed(reason) { failures.push(i); reasons.push(reason); }
        }));
    }
    return { wire, keys, invite, jobs, codes, saved, complete, active, failures, retries, reasons, labels, proposals };
}

test('device names stay out of discovery and approval, then reach both saves on the signed channel', async () => {
    const names = ['Studio Mini', '平板电脑'];
    const { wire, invite, jobs, saved, labels, proposals } = await pendingPairing(network, ['headless', 'browser'], names);
    try {
        for (const name of names) {
            expect(invite).not.toContain(name);
            for (const endpoint of wire.endpoints) expect(JSON.stringify(endpoint.address)).not.toContain(name);
        }
        await wire.handshake();
        expect(wire.queue).toHaveLength(0);
        await jobs[0].accept!();
        expect(wire.queue.map(entry => entry.frame[3])).toEqual(['approve']);
        expect(wire.queue[0].frame).not.toContain(names[0]);
        await wire.step();
        expect(wire.queue.map(entry => entry.frame[3])).toEqual(['join', 'device-name']);
        expect(wire.queue[0].frame).not.toContain(names[1]);
        await wire.step();
        expect(wire.queue.map(entry => entry.frame[3])).toEqual(['device-name', 'device-name']);
        expect(saved).toHaveLength(0);
        await wire.drain();
        expect(proposals).toEqual([names[1], names[0]]);
        expect(labels).toEqual([undefined, 'headless']);
        expect(saved[0].secret).toBe(saved[1].secret);
    } finally { jobs.forEach(job => job.stop()); }
});

test('a legacy peer on either side retains role negotiation without waiting for names', async () => {
    for (const names of [['Node'], [undefined, 'Browser']]) {
        const { wire, jobs, saved, labels, proposals } = await pendingPairing(network, ['headless', 'browser'], names);
        try {
            await wire.handshake();
            await jobs[0].accept!();
            await wire.drain();
            expect(saved).toHaveLength(2);
            expect(labels).toEqual([undefined, 'headless']);
            expect(proposals).toEqual([undefined, undefined]);
        } finally { jobs.forEach(job => job.stop()); }
    }
});

test('name exchange is bounded when a peer advertises support but never supplies its name', async () => {
    using clock = deadlineClock();
    const { wire, jobs, saved, failures, reasons } = await pendingPairing(network, [], ['Node', 'Browser']);
    try {
        await wire.handshake();
        await jobs[0].accept!();
        await wire.step(); // approve
        await wire.step(); // join
        clock.advance(15_000);
        expect(failures.sort()).toEqual([0, 1]);
        expect(reasons).toEqual(['interrupted', 'interrupted']);
        expect(saved).toHaveLength(0);
    } finally { jobs.forEach(job => job.stop()); }
});

test('only a mutually supported Headless invitation identifies a node at approval', async () => {
    for (const roles of [['headless', 'browser'], ['headless', undefined], [undefined, 'browser'], ['browser', 'browser']] as const) {
        const { wire, jobs, saved, labels } = await pendingPairing(network, [...roles]);
        try {
            await wire.handshake();
            expect(labels).toHaveLength(0);
            await jobs[0].accept!();
            await wire.drain();
            expect(saved).toHaveLength(2);
            expect(labels).toEqual([undefined, roles[0] === 'headless' && roles[1] === 'browser' ? 'headless' : undefined]);
        } finally { for (const job of jobs) job.stop(); }
    }
});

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
        await wire.step(); // Scanner verifies the issuer's receipt before replying.
        expect(complete).toEqual([]);
        expect(wire.endpoints[2].closed).toBe(false);
        await wire.step();
        expect(complete).toEqual([0]);
        wire.endpoints[2].events.closed();
        expect(complete.sort()).toEqual([0, 1]);
    } finally { jobs.forEach(job => job.stop()); }
});

test('disconnect after the scanner saves but before the issuer receives join fails both sides', async () => {
    const { wire, jobs, keys, saved, complete, failures, reasons } = await pairing();
    try {
        await jobs[0].accept!();
        await wire.step(); // Deliver approval, leaving join in transit.
        expect(saved[1].key).toBe(keys[0].publicKey);
        expect(saved[0]).toBeUndefined();
        const [issuer, , scanner] = wire.endpoints;
        scanner.events.closed();
        issuer.events.closed();
        expect(complete).toEqual([]);
        expect(failures).toEqual([1, 0]);
        expect(reasons).toEqual(['interrupted', 'interrupted']);
    } finally { jobs.forEach(job => job.stop()); }
});

test('a lost final receipt interrupts only the side still waiting for confirmation', async () => {
    const { wire, jobs, saved, complete, failures, reasons } = await pairing();
    try {
        await jobs[0].accept!();
        await wire.step(); // approve
        await wire.step(); // join
        expect(saved[0].secret).toBe(saved[1].secret);
        await wire.step(); // The scanner has verified the issuer's signed receipt.
        expect(complete).toEqual([]);
        wire.endpoints[0].events.closed();
        wire.endpoints[2].events.closed();
        await expect(wire.step()).rejects.toThrow('closed');
        expect(complete).toEqual([1]);
        expect(failures).toEqual([0]);
        expect(reasons).toEqual(['interrupted']);
    } finally { jobs.forEach(job => job.stop()); }
});

test('expiry while both saved receipts are in transit cannot confirm either pairing', async () => {
    using clock = deadlineClock();
    const { wire, jobs, saved, complete, failures, reasons } = await pairing();
    try {
        await jobs[0].accept!();
        await wire.step();
        await wire.step();
        expect(saved[0].secret).toBe(saved[1].secret);
        clock.advance(600000);
        expect(complete).toEqual([]);
        expect(failures.sort()).toEqual([0, 1]);
        expect(reasons).toEqual(['expired', 'expired']);
        expect(wire.endpoints.every(e => e.closed)).toBe(true);
    } finally { jobs.forEach(job => job.stop()); }
});

test('silent scanner retries once in the issuer’s passive room and still needs matching codes and approval', async () => {
    using clock = deadlineClock();
    const { wire, invite, jobs, codes, saved, retries, failures, complete } = await pendingPairing();
    const [issuer, listener, scanner] = wire.endpoints;
    expect(listener.mode).toBe('passive');
    expect(listener.address).toEqual(await route(JSON.parse(invite)[2], network, 'pair-retry'));
    expect(listener.address.room).not.toBe(issuer.address.room);
    expect(listener.address.secret).not.toBe(issuer.address.secret);
    clock.advance(25000);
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
    clock.advance(90000);
    expect(retries).toEqual([1]);
    expect(failures).toEqual([]);
    expect(saved).toEqual([]);
    expect(jobs[1].accept).toBeUndefined();
    await jobs[0].accept!();
    await wire.drain();
    expect(complete).toEqual([0]);
    clock.advance(2000); // The issuer's leave event never arrives.
    expect(complete.sort()).toEqual([0, 1]);
    expect(wire.endpoints.every(e => e.closed)).toBe(true);
});

test('peer failure on both sides promotes the existing listener and never starts a third attempt', async () => {
    using clock = deadlineClock();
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
    clock.advance(600000);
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
        scanner.events.closed();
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

test('a bundled TURN offer can finish gathering before the scanner starts its one retry', async () => {
    using clock = deadlineClock();
    const turn = createTurnGrant({
        kind: 'self-hosted', url: 'turn:example.org?transport=udp',
        username: String(Math.floor(Date.now() / 1000) + 180), credential: btoa('synthetic-test-value')
    });
    const { jobs, retries, reasons } = await pendingPairing({ ...network, turn });
    try {
        clock.advance(30000);
        expect(retries).toEqual([]);
        clock.advance(15000);
        await settle();
        expect(retries).toEqual([1]);
        clock.advance(45000);
        expect(reasons).toEqual(['timeout']);
    } finally {
        jobs.forEach(job => job.stop());
        turn.revoke();
    }
});

test('late discovery allows time for ICE and a silent retry retains the direct connection diagnosis', async () => {
    using clock = deadlineClock();
    const { wire, jobs, retries, reasons } = await pendingPairing();
    try {
        const scanner = wire.endpoints[2].events;
        clock.advance(11000);
        scanner.negotiating!();
        clock.advance(24999);
        scanner.negotiating!();
        expect(retries).toEqual([]);
        clock.advance(1);
        await settle();
        expect(retries).toEqual([1]);
        clock.advance(45000);
        expect(reasons).toEqual(['peer']);
    } finally { jobs.forEach(job => job.stop()); }
});

test('relay failure renews discovery without shortening or extending the issuer’s ten-minute QR window', async () => {
    using clock = deadlineClock();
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
    clock.advance(45000);
    expect(retries).toEqual([1]);
    expect(failures).toEqual([1]);
    expect(reasons).toEqual(['timeout']);
    clock.advance(JSON.parse(invite)[1] - Date.now() - 1);
    expect(failures).toEqual([1]);
    clock.advance(1);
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
    using clock = deadlineClock();
    const { wire, jobs, failures } = await pendingPairing();
    const [issuer, listener] = wire.endpoints;
    let release!: () => void;
    listener.leaving = new Promise(resolve => { release = resolve; });
    issuer.events.unreachable!('relay');
    jobs.forEach(job => job.stop());
    release();
    await settle();
    clock.advance(600000);
    expect(wire.endpoints).toHaveLength(3);
    expect(failures).toEqual([]);
});

test('cancellation and invalidation cannot restart discovery', async () => {
    using clock = deadlineClock();
    const { jobs, wire, retries, active } = await pendingPairing();
    jobs[0].stop();
    wire.endpoints[0].events.unreachable!('relay');
    active[1] = false;
    clock.advance(600000);
    expect(retries).toEqual([]);
    expect(wire.endpoints.every(e => e.closed)).toBe(true);
});

test('expiry prevents a discovery retry', async () => {
    const expiring = await pendingPairing();
    const clock = spyOn(Date, 'now').mockReturnValue(JSON.parse(expiring.invite)[1]);
    try {
        expiring.wire.endpoints[2].events.unreachable!('peer');
        expect(expiring.reasons).toEqual(['expired']);
        expect(expiring.retries).toEqual([]);
    } finally { clock.mockRestore(); expiring.jobs[0].stop(); }
});

test('once hello starts, discovery errors cannot replace the channel and a silent handshake fails closed', async () => {
    using clock = deadlineClock();
    const { wire, retries, reasons, jobs } = await pendingPairing();
    const scanner = wire.endpoints[2].events;
    await scanner.connected(nonce(), nonce());
    scanner.unreachable!('peer');
    scanner.unreachable!('relay');
    clock.advance(70000);
    expect(retries).toEqual([]);
    expect(reasons).toEqual(['handshake']);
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

test('public signalling requires explicit secure relays, STUN can be disabled', () => {
    expect(validateNetwork({ relays: ['wss://example.org'], stun: [] }).stun).toEqual([]);
    for (const relay of ['', 'ws://example.org', 'wss://a@example.org', 'wss://example.org?token=foo'])
        expect(() => validateNetwork({ relays: [relay], stun: [] })).toThrow();
    expect(() => validateNetwork({ relays: [], stun: [] })).toThrow();
    expect(() => validateNetwork({ relays: ['wss://example.org'], stun: ['turn:example.org'] })).toThrow();
});

// A second adapter with an explicitly driven ordered delivery queue. No WebRTC or SDK.
async function channels(tamper = false) {
    const keys = await Promise.all([me(), me()]);
    const route = { room: nonce(), secret: nonce(), relays: [], stun: [] };
    const ends: ChannelEvents[] = [];
    const pending: (() => Promise<void>)[] = [];
    const transport: PairTransport = {
        open(_, events) {
            const i = ends.push(events) - 1;
            return {
                async send(frame, bytes) { pending.push(() => ends[1 - i].message(frame, bytes)); },
                async close() { events.closed(); }
            };
        }
    };
    const delivered: string[][] = [];
    const sessions: Session[] = keys.map((me, i) => connect(transport, route, me, 'v', keys[1 - i].publicKey, {
        check() {}, async ready() {}, closed() {},
        async message(fields) { delivered.push(fields); }
    }));
    const a = nonce(), b = nonce();
    await ends[0].connected(a, b);
    await ends[1].connected(b, tamper ? nonce() : a);
    while (pending.length) await pending.shift()!();
    return { sessions, pending, delivered };
}
test('mutual proof binds the actual channel and signed messages cannot be replayed', async () => {
    await expect(channels(true)).rejects.toThrow();
    const { sessions, pending, delivered } = await channels();
    await sessions[0].send(['probe']);
    await pending[0]();
    await expect(pending[0]()).rejects.toThrow();
    expect(delivered).toEqual([['probe']]);
    await sessions[0].close();
    await expect(sessions[0].send(['probe'])).rejects.toThrow();
});
