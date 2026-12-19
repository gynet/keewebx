import { afterEach, beforeEach, expect, jest, mock, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { pair, route, type Pair } from '../src/pairing';
import { connect } from '../src/session';
import { createTurnGrant, type Network, type PairTransport, type TurnGrant } from '../src/transport';
import { link, me, network } from './link';

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

function temporaryRelay() {
    return createTurnGrant({
        kind: 'keewebx', url: 'turns:turn.example.org:443?transport=tcp',
        username: 'synthetic-username', credential: 'synthetic-credential', expiresAt: Date.now() + 120_000
    });
}

function observedLink() {
    const wire = link();
    let notify!: () => void;
    const bothRelayed = new Promise<void>(resolve => { notify = resolve; });
    const transport: PairTransport = {
        open(address, events, mode) {
            const channel = wire.transport.open(address, events, mode);
            if (wire.endpoints.filter(entry => entry.address.turn).length === 2) notify();
            return channel;
        }
    };
    return { ...wire, bothRelayed, transport };
}

async function editors(requestRelay: Network['requestRelay'], purpose: 'sync' | 'catalog' = 'sync') {
    const wire = observedLink();
    const room = await route(nonce(), { ...network, requestRelay }, purpose);
    const keys = await Promise.all([me(), me()]);
    const messages: string[][] = [], failures: unknown[] = [];
    let failed!: () => void;
    const closed = new Promise<void>(resolve => { failed = resolve; });
    const sessions = keys.map((key, i) =>
        connect(wire.transport, room, key, purpose, keys[1 - i].publicKey, {
            check() {}, async ready() {}, async message(fields) { messages.push(fields); },
            closed(error) { failures.push(error); failed(); }
        }));
    return { wire, sessions, messages, failures, closed };
}

test('absent peers, discovery failures and successful direct sessions never request a relay', async () => {
    const request = mock(async () => temporaryRelay());
    const { wire, sessions, messages } = await editors(request);
    try {
        const [left, right] = wire.endpoints;
        left.events.unreachable!('relay');
        jest.advanceTimersByTime(90_000);
        expect(request).not.toHaveBeenCalled();
        for (const side of [left, right]) {
            expect(side.address.turn).toBeUndefined();
            side.events.negotiating!();
        }
        jest.advanceTimersByTime(9_999);
        await wire.handshake();
        expect(sessions[0].ping).toBeUndefined();
        expect(sessions[0].liveCatalog).toBe(false);
        left.events.unreachable!('peer');
        jest.advanceTimersByTime(60_000);
        await sessions[0].send(['direct']);
        await wire.drain();
        expect(messages).toEqual([['direct']]);
        expect(request).not.toHaveBeenCalled();
    } finally { await Promise.all(sessions.map(session => session.close())); }
});

test('the authenticated catalog sees only the active transport’s capability and pings outside the data stream', async () => {
    const grant = temporaryRelay();
    const wire = observedLink();
    const room = await route(nonce(), { ...network, requestRelay: async () => grant }, 'catalog');
    const reply = Promise.withResolvers<number>();
    const ping = mock(() => reply.promise);
    const transport: PairTransport = {
        open(address, events, mode) {
            const channel = wire.transport.open(address, events, mode);
            return address.turn ? { ...channel, liveCatalog: true, ping } : channel;
        }
    };
    const keys = await Promise.all([me(), me()]);
    const received: string[][] = [];
    const ready: boolean[] = [];
    const sessions = keys.map((key, i) =>
        connect(transport, room, key, 'catalog', keys[1 - i].publicKey, {
            liveCatalog: true, check() {}, closed() {},
            async ready() { ready.push(sessions[i].liveCatalog === true); },
            async message(fields) { received.push(fields); }
        }));
    try {
        const [session] = sessions;
        expect(session.ping).toBeUndefined();
        for (const side of wire.endpoints) side.events.negotiating!();
        jest.advanceTimersByTime(10_000);
        await wire.bothRelayed;
        expect(wire.endpoints.every(side => side.events.liveCatalog)).toBe(true);
        expect(session.liveCatalog).toBe(false);
        await expect(session.ping!()).rejects.toThrow('not ready');
        expect(ping).not.toHaveBeenCalled();
        await wire.handshake();
        expect(ready).toEqual([true, true]);
        const pending = session.ping!();
        await session.send(['listing']);
        await wire.drain();
        reply.resolve(42);
        expect(await pending).toBe(42);
        expect(received).toEqual([['listing']]);
        expect(wire.queue).toHaveLength(0);
        await session.close();
        expect(session.liveCatalog).toBe(false);
    } finally {
        reply.resolve(42);
        await Promise.all(sessions.map(session => session.close()));
        grant.revoke();
    }
});

test('a failed negotiation and a slower remote timeout converge in one new room, leaving a direct session alone', async () => {
    const grant = temporaryRelay();
    const request = mock(async () => grant);
    const direct = await editors(request);
    const catalog = await editors(request, 'catalog');
    try {
        await direct.wire.handshake();
        const { wire } = catalog;
        const [first, second] = wire.endpoints;
        first.events.negotiating!();
        second.events.negotiating!();
        first.events.unreachable!('peer');
        first.events.unreachable!('peer');
        expect(request).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(10_000);
        await wire.bothRelayed;
        expect(request).toHaveBeenCalledTimes(2);
        expect(wire.endpoints).toHaveLength(4);
        expect(wire.endpoints.slice(0, 2).every(entry => entry.closed)).toBe(true);
        expect(wire.endpoints[2].address.room).not.toBe(first.address.room);
        expect(wire.endpoints[2].address.turn).toBe(grant);
        await first.events.connected(nonce(), nonce());
        first.events.closed();
        expect(wire.queue).toHaveLength(0);
        await wire.handshake();
        for (const side of [direct, catalog]) {
            await side.sessions[1].send(['updated']);
            await side.wire.drain();
            expect(side.messages).toEqual([['updated']]);
            expect(side.failures).toEqual([]);
        }
        expect(direct.wire.endpoints).toHaveLength(2);
    } finally {
        await Promise.all([...direct.sessions, ...catalog.sessions].map(session => session.close()));
        grant.revoke();
    }
});

test('pairing retains the invitation and requires the normal approval on the replacement channel', async () => {
    const grant = temporaryRelay();
    const requestRelay = mock(async () => grant);
    const wire = observedLink(), codes: string[] = [], peers: Pair[] = [];
    const failures: unknown[] = [], invitations: string[] = [], complete: number[] = [];
    const jobs = [];
    try {
        for (const i of [0, 1]) {
            jobs.push(await pair(wire.transport, await me(), 'device', { ...network, requestRelay }, invitations[0], {
                current: () => true, invite(text) { invitations.push(text); }, compare(code) { codes[i] = code; },
                async paired(peer) { peers[i] = peer; }, failed(reason) { failures.push(reason); },
                complete() { complete.push(i); }
            }));
        }
        const [issuer, standby, scanner] = wire.endpoints;
        issuer.events.negotiating!();
        scanner.events.negotiating!();
        jest.advanceTimersByTime(10_000);
        await wire.bothRelayed;
        expect(requestRelay).toHaveBeenCalledTimes(2);
        expect(standby.closed).toBe(false);
        jest.advanceTimersByTime(35_000);
        await wire.handshake();
        expect(standby.closed).toBe(true);
        expect(invitations).toHaveLength(1);
        expect(codes).toHaveLength(2);
        expect(codes[0]).toBe(codes[1]);
        expect(peers).toHaveLength(0);
        await jobs[0].accept!();
        await wire.drain();
        jest.advanceTimersByTime(2_000);
        expect(peers[0].secret).toBe(peers[1].secret);
        expect(complete.sort()).toEqual([0, 1]);
        expect(failures).toEqual([]);
    } finally {
        jobs.forEach(job => job.stop());
        grant.revoke();
    }
});

test('cancellation and the relay deadline each abort their own request and discard late grants', async () => {
    const grant = temporaryRelay();
    const signals: AbortSignal[] = [];
    let release!: (grant: TurnGrant) => void;
    const pending = new Promise<TurnGrant>(resolve => { release = resolve; });
    const { sessions, wire, failures } = await editors(signal => { signals.push(signal); return pending; });
    try {
        for (const entry of wire.endpoints) entry.events.negotiating!();
        jest.advanceTimersByTime(10_000);
        await sessions[0].close();
        expect(signals.map(signal => signal.aborted)).toEqual([true, false]);
        jest.advanceTimersByTime(45_000);
        expect(signals[1].aborted).toBe(true);
        expect(failures).toHaveLength(1);
        release(grant);
        await pending;
        expect(wire.endpoints).toHaveLength(2);
        expect(grant.signal.aborted).toBe(false);
    } finally {
        await Promise.all(sessions.map(session => session.close()));
        grant.revoke();
    }
});

test('closing during the old room’s leave prevents opening a replacement', async () => {
    const grant = temporaryRelay();
    const request = mock(async () => grant);
    const { sessions, wire, failures } = await editors(request);
    let release!: () => void;
    const first = wire.endpoints[0];
    first.leaving = new Promise<void>(resolve => { release = resolve; });
    try {
        first.events.negotiating!();
        first.events.unreachable!('peer');
        expect(first.closed).toBe(true);
        expect(request).toHaveBeenCalledTimes(1);
        const closing = sessions[0].close();
        release();
        await closing;
        expect(wire.endpoints).toHaveLength(2);
        expect(failures).toEqual([]);
    } finally {
        release();
        await Promise.all(sessions.map(session => session.close()));
        grant.revoke();
    }
});

test('a refused relay ends the attempt once without reopening the direct room', async () => {
    const refusal = Error('relay unavailable');
    const request = mock(async () => { throw refusal; });
    const { sessions, wire, failures, closed } = await editors(request);
    try {
        const first = wire.endpoints[0];
        first.events.negotiating!();
        first.events.unreachable!('peer');
        await closed;
        jest.advanceTimersByTime(90_000);
        expect(failures).toEqual([refusal]);
        expect(request).toHaveBeenCalledTimes(1);
        expect(wire.endpoints).toHaveLength(2);
    } finally { await Promise.all(sessions.map(session => session.close())); }
});
