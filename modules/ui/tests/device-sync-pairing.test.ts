import { test, expect } from 'bun:test';
import { generateIdentity, identity, nonce } from '../../vault/src/comp/device-sync/identity';
import { newInvitation, pair, route, type Pair } from '../../vault/src/comp/device-sync/pairing';
import { Permissions } from '../../vault/src/comp/device-sync/permissions';
import { connect } from '../../vault/src/comp/device-sync/session';
import { validateNetwork, type PairTransport, type ChannelEvents } from '../../vault/src/comp/device-sync/transport';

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

test('pairing and vault rendezvous have independent rooms and secrets', async () => {
    const secret = nonce();
    const a = await route(secret, network, 'pair');
    const b = await route(secret, network, 'sync');
    expect(new Set([a.room, a.secret, b.room, b.secret, secret]).size).toBe(5);
    expect(await route(secret, network, 'sync')).toEqual(b);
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
