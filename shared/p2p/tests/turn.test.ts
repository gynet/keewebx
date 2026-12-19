import { afterEach, beforeEach, expect, jest, setSystemTime, test } from 'bun:test';
import { route } from '../src/pairing';
import { checkTurn, createHeadlessTurnGrant, createTurnGrant, turnServer, type TurnInput } from '../src/turn';

const now = 1_800_000_000_000;
const expiry = now / 1000 + 90;
const input: TurnInput = {
    kind: 'self-hosted', url: 'turn:relay.example?transport=udp', username: expiry + ':test-device',
    credential: btoa(String.fromCharCode(...Array.from({ length: 20 }, (_, i) => 255 - i)))
};

beforeEach(() => { jest.useFakeTimers(); setSystemTime(now); });
afterEach(() => { jest.useRealTimers(); setSystemTime(); });

test('hosted browser and node grants share a route with independent two-hour and one-day limits', async () => {
    const hosted = {
        kind: 'keewebx' as const, url: 'turns:turn.example.org:443?transport=tcp',
        username: 'synthetic-username', credential: 'synthetic-credential'
    };
    const browserEnd = now + 7_200_000, nodeEnd = now + 86_400_000;
    expect(() => createTurnGrant({ ...hosted, expiresAt: browserEnd + 1 })).toThrow('TURN');
    expect(() => createHeadlessTurnGrant({ ...hosted, expiresAt: nodeEnd + 1 })).toThrow('TURN');
    const browser = createTurnGrant({ ...hosted, expiresAt: browserEnd });
    const node = createHeadlessTurnGrant({ ...hosted, username: 'synthetic-headless', expiresAt: nodeEnd });
    const [left, right] = await Promise.all([browser, node].map(turn =>
        route('a'.repeat(64), { relays: ['wss://example.test'], stun: [], turn }, 'catalog')));
    expect(left.room).toBe(right.room);
    expect(left.secret).toBe(right.secret);
    setSystemTime(browserEnd);
    expect(() => checkTurn(browser)).toThrow('inactive TURN grant');
    checkTurn(node);
    setSystemTime(nodeEnd);
    expect(() => checkTurn(node)).toThrow('inactive TURN grant');
});

test('explicit UDP, TCP and TLS URLs normalize to a single endpoint with a port', () => {
    for (const [url, normalized] of [
        ['TuRn:RELAY.Example?transport=UDP', 'turn:relay.example:3478?transport=udp'],
        ['turn:localhost?transport=tcp', 'turn:localhost:3478?transport=tcp'],
        ['turn:192.0.2.1:65535?transport=udp', 'turn:192.0.2.1:65535?transport=udp'],
        ['turn:[2001:0DB8:0:0:0:0:0:1]?transport=tcp', 'turn:[2001:db8::1]:3478?transport=tcp'],
        ['turns:[::1]:443?transport=tcp', 'turns:[::1]:443?transport=tcp'],
        ['turns:Relay-1.Example?transport=tcp', 'turns:relay-1.example:5349?transport=tcp']
    ]) {
        const grant = createTurnGrant({ ...input, url });
        expect(grant.kind).toBe('self-hosted');
        expect(grant.url).toBe(normalized);
        expect(turnServer(grant).urls).toBe(normalized);
        grant.revoke();
    }
});

test('rejects ambiguous addresses, additional endpoints, userinfo and unsupported transports', () => {
    for (const host of [
        '', '.', 'localhost.', '.host', 'bad..org', 'bad_host', '-bad', 'bad-.example', 'K.example',
        'a'.repeat(64) + '.org', ('a'.repeat(63) + '.').repeat(3) + 'x'.repeat(62),
        '127.1', '127.0.00.1', '256.1.1.1', '0x7f000001', '2130706433', '::1', '[1:2]', '[:::1]',
        '[fe80::1%25en0]', '[127.0.0.1]', 'bad:0', 'bad:65536', 'bad:01', 'bad:', 'bad:-1', 'bad:1:2',
        '//host', 'host/', 'host/path', 'host#test', 'user:password@host', '%65xample.org', 'host\\x',
        'host\n', 'host,other', 'relay.example?transport=tcp&x=y'
    ]) {
        expect(() => createTurnGrant({ ...input, url: 'turn:' + host + '?transport=udp' })).toThrow('invalid TURN');
    }
    for (const url of [
        'turn:host', 'turns:host?transport=udp', 'stun:host?transport=udp', 'turn:host?transport=tls',
        'turn:host?transport=udp&transport=tcp', input.url + '#', input.url + '\n', ' ' + input.url,
        input.url + ',' + input.url, 'x'.repeat(1024)
    ]) expect(() => createTurnGrant({ ...input, url })).toThrow('invalid TURN');
    expect(jest.getTimerCount()).toBe(0);
});

test('accepts short-lived coturn REST HMACs and keeps both fields out of serialized configuration', async () => {
    for (const hash of ['SHA-1', 'SHA-256']) {
        const username = hash === 'SHA-1' ? String(expiry) : expiry + ':device@example.org';
        const seed = new TextEncoder().encode('synthetic TURN test key');
        const key = await crypto.subtle.importKey('raw', seed, { name: 'HMAC', hash }, false, ['sign']);
        const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(username));
        const credential = btoa(String.fromCharCode(...new Uint8Array(mac)));
        const settings: TurnInput = { ...input, kind: 'third-party', username, credential };
        const grant = createTurnGrant(settings);
        settings.credential = settings.username = settings.url = '';
        expect(grant.kind).toBe('third-party');
        expect(grant.expiresAt).toBe(expiry * 1000);
        expect(Object.isFrozen(grant)).toBe(true);
        const server = turnServer(grant);
        expect(server.username === username && server.credential === credential).toBe(true);
        for (const value of [server, [server], { iceServers: [server] }, { grant, iceServers: [server] }, { ...server }]) {
            const json = JSON.stringify(value);
            expect(json.includes(username) || json.includes(credential)).toBe(false);
        }
        expect(Object.keys(server)).toEqual(['urls']);
        expect(Reflect.set(server, 'credential', '')).toBe(false);
        grant.revoke();
        expect(() => server.credential).toThrow('inactive TURN grant');
    }
});

test('rejects static, stale, unbounded and malformed REST credentials', () => {
    for (const username of [
        '', 'static', 'user:' + expiry, String(expiry - 90), String(expiry - 91), String(expiry + 86400),
        String(expiry * 1000), expiry + ':', expiry + ':a:b', expiry + ':a b', expiry + ':bad\n',
        expiry + ':' + 'x'.repeat(118)
    ]) expect(() => createTurnGrant({ ...input, username })).toThrow('TURN');
    for (const credential of [
        '', 'static-secret', 'a'.repeat(1024), btoa('x'.repeat(20)), btoa('ab'.repeat(16)),
        input.credential.slice(0, -1), input.credential.replace('/', '_'), input.credential + '\n',
        input.credential.slice(0, -2) + 'B=', '0'.repeat(40), '0'.repeat(64)
    ]) expect(() => createTurnGrant({ ...input, credential })).toThrow('invalid TURN');
    expect(jest.getTimerCount()).toBe(0);
    const grant = createTurnGrant({ ...input, username: String(now / 1000 + 86400) });
    grant.revoke();
});

test('malformed inputs and forged handles cannot disclose credentials through errors', () => {
    const grant = createTurnGrant(input);
    const trap = new Proxy(input, { get() { throw Error(input.credential); } });
    for (const invalid of [null, trap, { ...input, kind: 'direct' }, { ...input, username: expiry },
        { ...input, url: 'turn:' + input.credential + '@host?transport=udp' }]) {
        expect(() => createTurnGrant(invalid as TurnInput)).toThrow(/^invalid TURN settings$/);
    }
    for (const forged of [null, undefined, trap, { ...grant }, Object.create(grant), JSON.parse(JSON.stringify(grant))]) {
        expect(() => checkTurn(forged)).toThrow(/^inactive TURN grant$/);
        expect(() => turnServer(forged)).toThrow(/^inactive TURN grant$/);
    }
    checkTurn(grant);
    grant.revoke();
});

test('revocation removes credentials before notifying listeners and cancels only its own timer', () => {
    const first = createTurnGrant(input), second = createTurnGrant(input);
    let aborted = 0;
    first.signal.addEventListener('abort', () => {
        aborted++;
        expect(() => turnServer(first)).toThrow('inactive TURN');
        first.revoke();
    });
    expect(jest.getTimerCount()).toBe(2);
    first.revoke();
    first.revoke();
    expect(aborted).toBe(1);
    expect(first.signal.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(1);
    expect(() => checkTurn(first)).toThrow('inactive TURN');
    checkTurn(second);
    second.revoke();
    expect(jest.getTimerCount()).toBe(0);
});

test('timer automatically aborts an unused grant at expiry', () => {
    const grant = createTurnGrant(input);
    jest.advanceTimersByTime(89999);
    expect(grant.signal.aborted).toBe(false);
    jest.advanceTimersByTime(1);
    expect(grant.signal.aborted).toBe(true);
    expect(() => turnServer(grant)).toThrow('inactive TURN');
    expect(jest.getTimerCount()).toBe(0);
});

test('wall-clock expiry invalidates both access paths before a suspended timer runs', () => {
    const grants = [createTurnGrant(input), createTurnGrant(input)];
    setSystemTime(expiry * 1000);
    expect(() => checkTurn(grants[0])).toThrow('inactive TURN');
    expect(() => turnServer(grants[1])).toThrow('inactive TURN');
    expect(grants.every(g => g.signal.aborted)).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
    setSystemTime(now);
    expect(() => checkTurn(grants[1])).toThrow('inactive TURN');
});

test('both peers must agree on TURN policy, while their short-lived credentials stay independent', async () => {
    const secret = 'a'.repeat(64);
    const direct = { relays: ['wss://example.test'], stun: [] };
    const grants = [
        createTurnGrant(input),
        createTurnGrant({
            ...input, url: 'turn:RELAY.example:3478?transport=UDP', username: expiry + ':second-device',
            credential: btoa(String.fromCharCode(...Array.from({ length: 20 }, (_, i) => i)))
        }),
        createTurnGrant({ ...input, kind: 'third-party' }),
        createTurnGrant({ ...input, url: 'turn:other.example?transport=udp' })
    ];
    try {
        for (const purpose of ['pair', 'pair-retry', 'catalog', 'sync', 'notice'] as const) {
            const original = await route(secret, direct, purpose);
            const [a, b, thirdParty, other] = await Promise.all(
                grants.map(turn => route(secret, { ...direct, turn }, purpose))
            );
            for (const key of ['room', 'secret'] as const) {
                expect(a[key]).toBe(b[key]);
                expect(new Set([original[key], a[key], thirdParty[key], other[key]]).size).toBe(4);
            }
        }
    } finally {
        grants.forEach(grant => grant.revoke());
    }
    await expect(route(secret, { ...direct, turn: grants[0] }, 'sync')).rejects.toThrow('inactive TURN grant');
});
