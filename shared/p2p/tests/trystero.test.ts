import { afterEach, beforeEach, expect, jest, mock, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { ChannelInterrupted, createTurnGrant, type ChannelEvents, type TurnGrant, type TurnKind } from '@keewebx/p2p/transport';
import type { ActionReceiveContext, SendOptions } from 'trystero';

const address = { room: nonce(), secret: nonce(), relays: ['wss://example.org'], stun: ['stun:example.org'] };
const description = () => ({ sdp: 'a=fingerprint:sha-256 ' + nonce().match(/../g)!.join(':') + '\r\n' });

class TestPeer extends EventTarget {
    connectionState?: RTCPeerConnectionState;
    iceConnectionState?: RTCIceConnectionState;
    localDescription = description();
    remoteDescription = description();
    sctp = { transport: { iceTransport: new EventTarget() } };
    closed = mock(() => {});
    write = mock(() => {});
    createDataChannel() { return { send: this.write }; }
    constructor(private config: RTCConfiguration = {}) { super(); }
    getConfiguration() { return this.config; }
    setConfiguration(config: RTCConfiguration) { this.config = config; }
    async getStats(): Promise<RTCStatsReport> { return new Map(); }
    close() { this.closed(); }
}
const original = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
beforeEach(() => {
    Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, value: TestPeer });
});
afterEach(() => {
    if (original) Object.defineProperty(globalThis, 'RTCPeerConnection', original);
    else Reflect.deleteProperty(globalThis, 'RTCPeerConnection');
});

function room(config: { trickleIce: boolean; passive: boolean; rtcConfig: RTCConfiguration;
    rtcPolyfill: typeof TestPeer; relayConfig: { urls: string[] } }) {
    let error!: (event: { code: string }) => void;
    let joined!: (event: { peerId: string }) => void;
    let message!: (data: unknown, ctx: { peerId: string; metadata?: unknown }) => void;
    let receive!: (ctx: Partial<ActionReceiveContext>) => boolean | Promise<boolean>;
    const connection = new config.rtcPolyfill(config.rtcConfig);
    const ice = connection.sctp.transport.iceTransport;
    const peer = { direct: true, connection };
    const sent: SendOptions[] = [];
    const action = {
        onReceive(handler: typeof receive) { receive = handler; },
        onMessage(handler: typeof message) { message = handler; },
        async send(_data: unknown, options: SendOptions) { sent.push(options); }
    };
    function capability() {
        let feature!: typeof message;
        let admit!: typeof receive;
        return {
            onReceive(handler: typeof receive) { admit = handler; },
            onMessage(handler: typeof message) { feature = handler; },
            send: mock(async (_version: string, _options: SendOptions) => {}),
            message: (data: unknown, peerId = 'a', metadata?: unknown) => feature(data, { peerId, metadata }),
            receive: (ctx: Partial<ActionReceiveContext>) => admit({ peerId: 'a', ...ctx })
        };
    }
    const live = capability(), names = capability();
    return {
        peer, ice, sent, action, connection, live, names,
        ping: mock(async (_target: string) => 23),
        feature: live.message, admitFeature: live.receive,
        receive: (ctx: Partial<ActionReceiveContext>) => receive({ peerId: 'a', ...ctx }),
        message: (data: unknown, metadata?: unknown) => message(data, { peerId: 'a', metadata }),
        config, fail(code: string) { error({ code }); }, join() { joined({ peerId: 'a' }); },
        onError(handler: typeof error) { error = handler; },
        onPeerJoin(handler: typeof joined) { joined = handler; },
        onPeerLeave() {}, leave: mock(async () => {}),
        getPeers: () => ({ a: peer }),
        makeAction: (name: string) => name === 'kwxLive' ? live : name === 'kwxName' ? names : action
    };
}
let latest: ReturnType<typeof room>;
let sockets: Record<string, { readyState: number; url: string }> = {};
mock.module('trystero', () => ({
    joinRoom: (config: Parameters<typeof room>[0]) => latest = room(config),
    getRelaySockets: () => sockets
}));
const { trystero, rtcDiagnostics, rtcTransport } = await import('../src/browser/trystero');

test('a constructor wrapper that bypasses the room guards cannot leave an active offer', () => {
    let unguarded: TestPeer | undefined;
    const wrapper = new Proxy(TestPeer, {
        construct(target, args) { return unguarded = new target(...args); }
    });
    Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, value: wrapper });
    expect(() => trystero.open(address, {
        async connected() {}, async message() {}, closed() {}
    })).toThrow('unverified peer implementation');
    expect(unguarded?.closed).toHaveBeenCalledTimes(1);
});

test('only pre-join relay and peer failures reach pairing, including when join and error are queued together', async () => {
    const log: string[] = [];
    const events: ChannelEvents = {
        unreachable(reason) { log.push(reason); }, async connected() { log.push('connected'); },
        async message() {}, closed() { log.push('closed'); }
    };
    const channel = trystero.open(address, events);
    expect(latest.config.trickleIce).toBe(true);
    latest.fail('decrypt-failed');
    latest.fail('handshake-failed');
    latest.fail('relay-failed');
    latest.fail('peer-connect-failed');
    latest.join();
    latest.fail('relay-failed');
    latest.fail('peer-connect-failed');
    await Bun.sleep(0);
    expect(log).toEqual(['peer', 'connected']);
    await channel.close();
    latest.fail('peer-connect-failed');
    await Bun.sleep(0);
    expect(log).toEqual(['peer', 'connected', 'closed']);
});

test('wait for the configured relay to recover and ignore late failures after cancel', async () => {
    jest.useFakeTimers();
    const errors: string[] = [];
    const channel = trystero.open(address, {
        unreachable(reason) { errors.push(reason); }, async connected() {}, async message() {}, closed() {}
    });
    try {
        latest.fail('relay-failed');
        jest.advanceTimersByTime(3000);
        await Promise.resolve();
        expect(errors).toEqual([]);
        sockets = { current: { url: 'wss://example.org/', readyState: 1 } };
        jest.advanceTimersByTime(2000);
        await Promise.resolve();
        expect(errors).toEqual([]);
        sockets = { other: { url: 'wss://other.example.org/', readyState: 1 } };
        latest.fail('relay-failed');
        jest.advanceTimersByTime(5000);
        for (let i = 0; i < 8; i++) await Promise.resolve();
        expect(errors).toEqual(['relay']);
        latest.fail('relay-failed');
        await channel.close();
        jest.advanceTimersByTime(5000);
        await Promise.resolve();
        expect(errors).toEqual(['relay']);
    } finally { await channel.close(); sockets = {}; jest.useRealTimers(); }
});

test('repeated discovery failures cannot keep postponing an offline diagnosis', async () => {
    jest.useFakeTimers();
    const unreachable = mock(() => {});
    const channel = trystero.open(address, { ...events, unreachable });
    try {
        for (let i = 0; i < 5; i++) {
            latest.fail('relay-failed');
            jest.advanceTimersByTime(1000);
            await Promise.resolve();
        }
        expect(unreachable).toHaveBeenCalledTimes(1);
        expect(unreachable).toHaveBeenCalledWith('relay');
        expect(rtcDiagnostics.snapshot().failure).toBe('discovery');
    } finally { await channel.close(); jest.useRealTimers(); }
});

test('a local offer is not evidence of discovery, and a remote description survives a pending relay warning', async () => {
    jest.useFakeTimers();
    const log: string[] = [];
    try {
        const channel = trystero.open(address, {
            negotiating() { log.push('found'); }, unreachable(reason) { log.push(reason); },
            async connected() {}, async message() {}, closed() {}
        });
        const peer = latest.connection;
        Object.defineProperty(peer, 'remoteDescription', { configurable: true, value: null });
        const signal = () => peer.dispatchEvent(new Event('signalingstatechange'));
        latest.fail('relay-failed');
        signal();
        await Promise.resolve();
        expect(log).toEqual([]);
        Object.defineProperty(peer, 'remoteDescription', { value: description() });
        signal();
        signal();
        await Promise.resolve();
        jest.advanceTimersByTime(5000);
        for (let i = 0; i < 8; i++) await Promise.resolve();
        expect(log).toEqual(['found']);
        await channel.close();
    } finally {
        jest.useRealTimers();
    }
});

test('both sides bundle ICE on retry using only the configured services, and only the scanner announces', async () => {
    for (const mode of ['passive', 'bundled'] as const) {
        const channel = trystero.open(address, { async connected() {}, async message() {}, closed() {} }, mode);
        expect(latest.config.passive).toBe(mode === 'passive');
        expect(latest.config.trickleIce).toBe(false);
        expect(latest.config.relayConfig.urls).toEqual(address.relays);
        expect(latest.config.rtcConfig.iceServers).toEqual([{ urls: address.stun[0] }]);
        await channel.close();
    }
});

function stats(local = 'host', remote = 'prflx') {
    return new Map<string, Record<string, unknown>>([
        ['unselected', { type: 'candidate-pair', state: 'succeeded', nominated: true,
            bytesSent: 99, localCandidateId: 'unused', remoteCandidateId: 'remote' }],
        ['unused', { type: 'local-candidate', candidateType: 'relay' }],
        ['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
        ['pair', { type: 'candidate-pair', id: 'pair', state: 'succeeded',
            localCandidateId: 'local', remoteCandidateId: 'remote' }],
        ['local', { type: 'local-candidate', candidateType: local, address: '192.0.2.4' }],
        ['remote', { type: 'remote-candidate', candidateType: remote, url: 'private.invalid' }]
    ]);
}

const copy = ['data', '1', 'tag', 'copy', 'id'];
const payload = new Uint8Array([1, 2, 3]);
const events: ChannelEvents = { async connected() {}, async message() {}, closed() {} };
async function joined(report = stats(), overrides: Partial<ChannelEvents> = {}, turn?: TurnGrant, transport = trystero) {
    const channel = transport.open({ ...address, turn }, { ...events, ...overrides });
    latest.connection.getStats = async () => report;
    latest.join();
    await Bun.sleep(0);
    return channel;
}

test('live catalogs advertise once before hello and accept only the current peer’s matching version', async () => {
    const received: boolean[] = [];
    const order: string[] = [];
    const channel = trystero.open(address, {
        ...events, liveCatalog: true,
        async connected() { order.push('connected'); await channel.send(['hello', 'key', 'challenge']); },
        async message() { received.push(channel.liveCatalog === true); }
    });
    latest.connection.getStats = async () => stats();
    latest.live.send.mockImplementation(async version => { order.push(version); });
    try {
        latest.join();
        await Bun.sleep(0);
        expect(order).toEqual(['1', 'connected']);
        expect(latest.live.send.mock.calls[0][1].target).toBe('a');
        expect(latest.sent).toHaveLength(1);
        expect(channel.liveCatalog).toBe(false);
        expect(latest.admitFeature({ byteLength: 2 })).toBe(false);
        expect(latest.admitFeature({ byteLength: 1, metadata: copy })).toBe(false);
        expect(latest.admitFeature({ byteLength: 1, peerId: 'b' })).toBe(false);
        latest.feature('1', 'b');
        latest.feature('1', 'a', copy);
        latest.feature('2');
        latest.feature(1);
        latest.message(['hello', 'key', 'challenge']);
        expect(latest.admitFeature({ byteLength: 1 })).toBe(true);
        latest.feature('1');
        latest.message(['proof', 'signature']);
        await Bun.sleep(0);
        expect(received).toEqual([false, true]);
        expect(channel.liveCatalog).toBe(true);
        expect(latest.admitFeature({ byteLength: 1 })).toBe(false);
    } finally { await channel.close(); }
    expect(channel.liveCatalog).toBe(false);
});

test('an unverified catalog path cannot announce support or begin its handshake', async () => {
    const connected = mock(async () => {});
    const channel = await joined(stats('host', 'relay'), { liveCatalog: true, connected });
    try {
        expect(connected).not.toHaveBeenCalled();
        expect(latest.live.send).not.toHaveBeenCalled();
        expect(latest.sent).toHaveLength(0);
        expect(channel.liveCatalog).toBe(false);
    } finally { await channel.close(); }
});

test('name support is separate from live catalog support and never broadcasts an actual name', async () => {
    const channel = await joined(stats(), { liveCatalog: true, deviceNames: true });
    try {
        expect(latest.names.send).toHaveBeenCalledTimes(1);
        expect(latest.names.send.mock.calls[0][0]).toBe('1');
        expect(latest.names.send.mock.calls[0][1].target).toBe('a');
        latest.feature('1');
        latest.names.message('1', 'b');
        latest.names.message('2');
        await Bun.sleep(0);
        expect(channel.liveCatalog).toBe(true);
        expect(channel.deviceNames).toBe(false);
        latest.names.message('1');
        await Bun.sleep(0);
        expect(channel.deviceNames).toBe(true);
        latest.connection.getStats = async () => stats('host', 'relay');
        await expect(channel.send(['data', '1', 'tag', 'device-name', 'Node'])).rejects.toThrow('direct route');
        expect(latest.sent).toHaveLength(0);
    } finally { await channel.close(); }
});

test('a pending ping never delays delivery or writes and does not imply live catalog support', async () => {
    const message = mock(async () => {});
    const channel = await joined(stats(), { message });
    const reply = Promise.withResolvers<number>();
    latest.ping.mockImplementation(() => reply.promise);
    try {
        const pending = channel.ping!();
        await Bun.sleep(0);
        expect(latest.ping).toHaveBeenCalledWith('a');
        expect(latest.live.send).not.toHaveBeenCalled();
        latest.message(copy);
        await channel.send(copy);
        await Bun.sleep(0);
        expect(message).toHaveBeenCalledTimes(1);
        expect(latest.sent).toHaveLength(1);
        reply.resolve(23);
        expect(await pending).toBe(23);
        expect(channel.liveCatalog).toBe(false);
        latest.connection.getStats = async () => stats('host', 'relay');
        await expect(channel.ping!()).rejects.toThrow('direct route');
        expect(latest.ping).toHaveBeenCalledTimes(1);
    } finally { reply.resolve(23); await channel.close(); }
});

test('a pong from a replaced connection cannot confirm the current peer is online', async () => {
    const channel = await joined();
    latest.ping.mockImplementation(async () => {
        latest.peer.connection = new TestPeer();
        return 5;
    });
    try {
        await expect(channel.ping!()).rejects.toThrow('closed');
    } finally { await channel.close(); }
});

test('a pong is discarded if the route becomes unverified during the round trip', async () => {
    const channel = await joined();
    latest.ping.mockImplementation(async () => {
        latest.connection.getStats = async () => stats('relay', 'relay');
        return 5;
    });
    try {
        await expect(channel.ping!()).rejects.toThrow('direct route');
    } finally { await channel.close(); }
});

test('the handshake and pairing confirmations still work when stats fail, but catalog metadata is guarded', async () => {
    const received: unknown[] = [];
    const channel = trystero.open(address, { ...events, async message(data) { received.push(data); } });
    latest.connection.getStats = async () => { throw Error('private error'); };
    latest.join();
    await Bun.sleep(0);
    try {
        const frames = [['hello', 'key', 'challenge'], ['proof', 'signature'], ['data', '1', 'tag', 'approve', 'a'],
            ['data', '2', 'tag', 'join', 'b'], ['data', '3', 'tag', 'saved']];
        for (const frame of frames) {
            await channel.send(frame);
            latest.message(frame);
        }
        await Bun.sleep(0);
        expect(received).toEqual(frames);
        expect(rtcDiagnostics.snapshot().route).toBe('unknown');
        await expect(channel.send(['data', '4', 'tag', 'offer', 'id', 'Synthetic'])).rejects.toThrow('direct route');
        expect(latest.sent).toHaveLength(frames.length);
        expect(rtcDiagnostics.snapshot().failure).toBe('unverified');
    } finally { await channel.close(); }
});

test('a fresh check of both selected candidates gates every send, even bytes on a pairing frame', async () => {
    for (const [local, remote] of [['relay', 'host'], ['srflx', 'relay'], ['host', 'private.invalid']]) {
        const channel = await joined();
        try {
            await channel.send(copy, payload);
            latest.connection.getStats = async () => stats(local, remote);
            await expect(channel.send(['proof', 'signature'], payload)).rejects.toThrow('direct route');
            expect(latest.sent).toHaveLength(1);
            expect(rtcDiagnostics.snapshot().failure).toBe(remote === 'private.invalid' ? 'unverified' : 'relay');
        } finally { await channel.close(); }
    }
});

test('Firefox selected pairs and the WebKit ICE transport provide explicit fallback evidence', async () => {
    const report = stats();
    report.delete('transport');
    report.get('pair')!.selected = true;
    const channel = await joined(report);
    try {
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'direct', local: 'host', remote: 'prflx' });
        await channel.send(copy, payload);
        const live = { local: { type: 'srflx' }, remote: { type: 'prflx' } };
        Object.assign(latest.ice, { getSelectedCandidatePair: () => live });
        report.clear();
        await channel.send(copy, payload);
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'direct', local: 'srflx', remote: 'prflx' });
        // A peer-reflexive candidate can have a different subtype in stats.
        latest.connection.getStats = async () => stats('srflx', 'srflx');
        await channel.send(copy, payload);
        live.remote.type = 'relay';
        await expect(channel.send(copy, payload)).rejects.toThrow('direct route');
        expect(latest.sent).toHaveLength(3);
    } finally { await channel.close(); }
});

test('a Chromium connectivity recheck needs independent confirmation from the live selected pair', async () => {
    const report = stats();
    report.get('pair')!.state = 'in-progress';
    const channel = await joined(report);
    try {
        expect(rtcDiagnostics.snapshot().route).toBe('unknown');
        Object.assign(latest.ice, { getSelectedCandidatePair: () => ({ local: { type: 'host' }, remote: { type: 'host' } }) });
        await channel.send(copy, payload);
        report.get('remote')!.candidateType = 'relay';
        await expect(channel.send(copy, payload)).rejects.toThrow('direct route');
        expect(latest.sent).toHaveLength(1);
    } finally { await channel.close(); }
});

test('nomination, ambiguous selections, wrong candidate roles and incomplete stats never grant access', async () => {
    for (const mutate of [
        (s: ReturnType<typeof stats>) => s.delete('transport'),
        (s: ReturnType<typeof stats>) => s.set('other', { type: 'transport', selectedCandidatePairId: 'unselected' }),
        (s: ReturnType<typeof stats>) => s.delete('remote'),
        (s: ReturnType<typeof stats>) => s.delete('pair'),
        (s: ReturnType<typeof stats>) => { s.get('pair')!.state = 'failed'; },
        (s: ReturnType<typeof stats>) => { s.get('local')!.type = 'remote-candidate'; }
    ]) {
        const report = stats();
        mutate(report);
        const channel = await joined(report);
        try {
            expect(rtcDiagnostics.snapshot().route).toBe('unknown');
            expect(await latest.receive({ byteLength: payload.length, metadata: copy })).toBe(false);
        } finally { await channel.close(); }
    }
});

test('incoming payloads are checked at admission and again before delivery', async () => {
    const received: unknown[] = [];
    const channel = await joined(stats(), { async message(frame) { received.push(frame); } });
    try {
        expect(await latest.receive({ byteLength: payload.length, metadata: copy })).toBe(true);
        latest.connection.getStats = async () => stats('host', 'relay');
        latest.message(payload, copy);
        await Bun.sleep(0);
        expect(received).toEqual([]);
        expect(rtcDiagnostics.snapshot().failure).toBe('relay');
    } finally { await channel.close(); }
});

test('ICE changes invalidate pending samples', async () => {
    const channel = await joined();
    try {
        let finish!: (report: RTCStatsReport) => void;
        latest.connection.getStats = () => new Promise(resolve => { finish = resolve; });
        const pending = channel.send(copy, payload);
        latest.connection.getStats = async () => stats('relay');
        latest.ice.dispatchEvent(new Event('selectedcandidatepairchange'));
        finish(stats());
        await expect(pending).rejects.toThrow('direct route');
        expect(latest.sent).toHaveLength(0);
    } finally { await channel.close(); }
});

test('a direct pair replaced while reading stats gets a fresh check and a single dispatch', async () => {
    const channel = await joined();
    try {
        const old = Promise.withResolvers<RTCStatsReport>();
        latest.connection.getStats = () => old.promise;
        const pending = channel.send(copy, payload);
        latest.connection.getStats = async () => stats('srflx', 'srflx');
        latest.ice.dispatchEvent(new Event('selectedcandidatepairchange'));
        old.resolve(stats());
        await pending;
        expect(latest.sent).toHaveLength(1);
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'direct', remote: 'srflx' });
    } finally { await channel.close(); }
});

test.each(['direct', 'relay', 'closed', 'timeout', 'guarded hello'])('protected dispatch waits for ICE selection: %s', async scenario => {
    jest.useFakeTimers();
    const channel = trystero.open(address, events);
    try {
        Object.assign(latest.ice, { state: 'connected' });
        latest.connection.getStats = async () => stats();
        latest.join();
        await Promise.resolve();
        await channel.send(['hello', 'key', 'challenge']);
        const authorize = mock(async () => {});
        const pending = scenario === 'guarded hello'
            ? channel.send(['hello', 'key', 'challenge'], undefined, authorize)
            : channel.send(copy, payload, authorize);
        for (let i = 0; i < 12; i++) await Promise.resolve();
        expect(latest.sent).toHaveLength(1);
        expect(authorize).not.toHaveBeenCalled();
        if (scenario === 'closed') await channel.close();
        else if (scenario === 'timeout') jest.advanceTimersByTime(260);
        else {
            latest.connection.getStats = async () => stats('host', scenario === 'relay' ? 'relay' : 'host');
            latest.ice.dispatchEvent(new Event('selectedcandidatepairchange'));
        }
        if (scenario === 'direct' || scenario === 'timeout' || scenario === 'guarded hello') {
            await pending;
            expect(authorize).toHaveBeenCalledTimes(1);
            expect(latest.sent).toHaveLength(2);
        } else {
            await expect(pending).rejects.toThrow('direct route');
            expect(authorize).not.toHaveBeenCalled();
            expect(latest.sent).toHaveLength(1);
        }
    } finally { await channel.close(); jest.useRealTimers(); }
});

test.each(['direct', 'revoked', 'relay', 'churn'])('route changes during storage admission: %s', async scenario => {
    const channel = await joined();
    try {
        let checks = 0;
        const pending = channel.send(copy, payload, async () => {
            checks++;
            if (checks === 1 || scenario === 'churn') {
                latest.connection.getStats = async () => stats('host', scenario === 'relay' ? 'relay' : 'host');
                latest.ice.dispatchEvent(new Event('selectedcandidatepairchange'));
            } else if (scenario === 'revoked') throw Error('grant revoked');
        });
        if (scenario === 'direct') await pending;
        else await expect(pending).rejects.toThrow(scenario === 'revoked' ? 'grant revoked' : 'direct route');
        expect(checks).toBe(scenario === 'relay' ? 1 : scenario === 'churn' ? 3 : 2);
        expect(latest.sent).toHaveLength(scenario === 'direct' ? 1 : 0);
    } finally { await channel.close(); }
});

test.each(['selectedcandidatepairchange', 'iceconnectionstatechange'])('%s aborts a chunked send immediately', async event => {
    const closed = mock(() => {});
    const channel = await joined(stats(), { closed });
    try {
        const started = Promise.withResolvers<AbortSignal>();
        latest.action.send = async (_, { signal }) => {
            if (!signal) throw Error('missing cancellation signal');
            started.resolve(signal);
            return new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(Error('aborted'))));
        };
        const pending = channel.send(copy, payload);
        const signal = await started.promise;
        expect(signal.aborted).toBe(false);
        const disconnected = event === 'iceconnectionstatechange';
        if (disconnected) latest.connection.iceConnectionState = 'disconnected';
        (disconnected ? latest.connection : latest.ice).dispatchEvent(new Event(event));
        expect(signal.aborted).toBe(true);
        await expect(pending).rejects.toThrow('aborted');
        expect(closed).toHaveBeenCalledTimes(1);
        expect(rtcDiagnostics.snapshot()).toMatchObject({
            route: 'idle', failure: disconnected ? 'interrupted' : 'unverified'
        });
    } finally { await channel.close(); }
});

test('diagnostics aggregate joined paths, scope discovery and expose only redacted fields', async () => {
    const seen: string[] = [];
    const off = rtcDiagnostics.subscribe(() => seen.push(JSON.stringify(rtcDiagnostics.snapshot())));
    sockets = { other: { url: 'wss://private.invalid/', readyState: 1 } };
    const first = await joined();
    const standby = trystero.open(address, events, 'passive');
    try {
        expect(rtcDiagnostics.snapshot()).toEqual({ webrtc: true, discovery: 'connecting',
            route: 'direct', local: 'host', remote: 'prflx', failure: null, relayAllowed: false, hasUnverifiedPath: false });
        sockets.current = { url: 'wss://example.org/', readyState: 1 };
        latest.join();
        await Bun.sleep(0);
        expect(rtcDiagnostics.snapshot()).toMatchObject({ discovery: 'online', route: 'unknown' });
        latest.connection.getStats = async () => stats('relay', 'private.invalid');
        latest.connection.dispatchEvent(new Event('iceconnectionstatechange'));
        await Bun.sleep(0);
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'relay', local: 'unknown', remote: 'unknown' });
        expect(seen.join('')).not.toMatch(/private|example|192\.0|fingerprint|secret|room|peerId/);
        await standby.close();
        expect(rtcDiagnostics.snapshot().route).toBe('direct');
        off();
        const count = seen.length;
        await first.close();
        expect(seen).toHaveLength(count);
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'idle', discovery: 'idle' });
    } finally { off(); await standby.close(); await first.close(); sockets = {}; }
});

test('polling detects a silent switch, drops stale samples and stops when the room closes', async () => {
    jest.useFakeTimers();
    const flush = async () => { for (let n = 0; n < 12; n++) await Promise.resolve(); };
    const channel = trystero.open(address, events);
    try {
        let finish!: (report: RTCStatsReport) => void;
        latest.connection.getStats = () => new Promise(resolve => { finish = resolve; });
        latest.join();
        await flush();
        let calls = 0;
        latest.connection.getStats = async () => { calls++; return stats(); };
        await channel.send(copy, payload);
        finish(stats('relay'));
        await flush();
        expect(rtcDiagnostics.snapshot().route).toBe('direct');
        latest.connection.getStats = async () => { calls++; return stats('host', 'relay'); };
        jest.advanceTimersByTime(2100);
        await flush();
        expect(rtcDiagnostics.snapshot().route).toBe('relay');
        await channel.close();
        const count = calls;
        latest.ice.dispatchEvent(new Event('selectedcandidatepairchange'));
        latest.connection.dispatchEvent(new Event('connectionstatechange'));
        jest.advanceTimersByTime(5000);
        await flush();
        expect(calls).toBe(count);
        expect(rtcDiagnostics.snapshot().route).toBe('idle');
    } finally { await channel.close(); jest.useRealTimers(); }
});

test('a hanging stats call cannot stall pairing or authorize vault data and close cancels pending checks', async () => {
    jest.useFakeTimers();
    try {
        for (const cancel of [false, true]) {
            const channel = trystero.open(address, events);
            latest.connection.getStats = () => new Promise(() => {});
            latest.join();
            await Promise.resolve();
            await channel.send(['hello', 'key', 'challenge']);
            const pending = channel.send(copy, payload);
            if (cancel) await channel.close();
            else jest.advanceTimersByTime(1600);
            await expect(pending).rejects.toThrow('direct route');
            expect(latest.sent).toHaveLength(1);
            expect(rtcDiagnostics.snapshot().failure).toBe(cancel ? null : 'unverified');
            await channel.close();
        }
    } finally { jest.useRealTimers(); }
});

test('the room cannot replace the bound connection while a direct route check is outstanding', async () => {
    const channel = await joined();
    try {
        const pending = channel.send(copy, payload);
        latest.peer.connection = Object.assign(new TestPeer(), latest.connection);
        await expect(pending).rejects.toThrow('closed');
        expect(latest.sent).toHaveLength(0);
        expect(await latest.receive({ byteLength: payload.length, metadata: copy })).toBe(false);
    } finally { await channel.close(); }
});

test('a disconnect drops the binding exactly once and leaves recovery to a new authenticated session', async () => {
    const closed = mock(() => {});
    const channel = await joined(stats(), { closed });
    const pc = Object.assign(latest.connection, { iceConnectionState: 'disconnected' });
    for (let i = 0; i < 2; i++) pc.dispatchEvent(new Event('iceconnectionstatechange'));
    expect(closed).toHaveBeenCalledTimes(1);
    expect(pc.closed).toHaveBeenCalledTimes(1);
    expect(closed).toHaveBeenCalledWith(expect.any(ChannelInterrupted));
    expect(rtcDiagnostics.snapshot().failure).toBe('interrupted');
    pc.iceConnectionState = 'connected';
    await expect(channel.send(copy, payload)).rejects.toThrow();
    expect(latest.sent).toHaveLength(0);
    await channel.close();
});

test.each(['connectionstatechange', 'statechange'])('%s alone invalidates a disconnected idle channel', async event => {
    for (const turn of [undefined, grant()]) {
        const closed = mock(() => {});
        const channel = await joined(turn ? stats('relay', 'relay') : stats(), { closed }, turn);
        try {
            const pc = latest.connection;
            pc.iceConnectionState = 'connected';
            const change = (state: 'disconnected' | 'connected') => {
                if (event === 'connectionstatechange') {
                    pc.connectionState = state;
                    pc.dispatchEvent(new Event(event));
                } else {
                    Object.assign(latest.ice, { state }).dispatchEvent(new Event(event));
                }
            };
            change('disconnected');
            expect(closed).toHaveBeenCalledTimes(1);
            expect(pc.closed).toHaveBeenCalledTimes(1);
            expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'idle', failure: 'interrupted' });
            change('connected');
            await expect(channel.send(copy, payload)).rejects.toThrow('closed');
            expect(latest.sent).toHaveLength(0);
            expect(closed).toHaveBeenCalledTimes(1);
        } finally { await channel.close(); turn?.revoke(); }
    }
});

test('a disconnect before the queued join prevents the handshake', async () => {
    const closed = mock(() => {});
    const connected = mock(async () => {});
    const channel = trystero.open(address, { ...events, connected, closed });
    try {
        latest.join();
        latest.connection.connectionState = 'disconnected';
        await Promise.resolve();
        expect(connected).not.toHaveBeenCalled();
        expect(closed).toHaveBeenCalledTimes(1);
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'idle', failure: 'interrupted' });
    } finally { await channel.close(); }
});

test('checking can recover but polling catches a silent transport failure', async () => {
    jest.useFakeTimers();
    const closed = mock(() => {});
    const channel = trystero.open(address, { ...events, closed });
    try {
        latest.connection.getStats = async () => stats();
        latest.join();
        await Promise.resolve();
        latest.connection.iceConnectionState = 'checking';
        latest.connection.dispatchEvent(new Event('iceconnectionstatechange'));
        expect(rtcDiagnostics.snapshot().route).toBe('unknown');
        latest.connection.iceConnectionState = 'completed';
        latest.connection.dispatchEvent(new Event('iceconnectionstatechange'));
        await channel.send(copy, payload);
        expect(latest.sent).toHaveLength(1);
        expect(closed).not.toHaveBeenCalled();
        Object.assign(latest.ice, { state: 'failed' });
        jest.advanceTimersByTime(2000);
        expect(closed).toHaveBeenCalledTimes(1);
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'idle', failure: 'interrupted' });
    } finally { await channel.close(); jest.useRealTimers(); }
});

test('a changed channel binding cannot authorize new writes', async () => {
    const channel = await joined();
    latest.connection.remoteDescription = description();
    await expect(channel.send(copy, payload)).rejects.toThrow();
    expect(latest.sent).toHaveLength(0);
    await channel.close();
});

test('failed offers close once and room teardown drains every remaining peer', async () => {
    for (const turn of [undefined, grant()]) {
        const channel = trystero.open({ ...address, turn }, events);
        try {
            const { rtcPolyfill: Peer, rtcConfig } = latest.config;
            for (let i = 0; i < 3; i++) {
                const pc = Object.assign(new Peer(rtcConfig), { iceConnectionState: 'failed' });
                pc.dispatchEvent(new Event('iceconnectionstatechange'));
                expect(pc.closed).toHaveBeenCalledTimes(1);
                pc.close();
                expect(pc.closed).toHaveBeenCalledTimes(1);
            }
            await channel.close();
            expect(latest.connection.closed).toHaveBeenCalledTimes(1);
        } finally { turn?.revoke(); await channel.close(); }
    }
});

test('an explicit lack of a selected pair overrides stale stats for direct and TURN paths', async () => {
    for (const turn of [undefined, grant()]) {
        try {
            const message = mock(async () => {});
            for (const operation of ['admission', 'send', 'delivery']) {
                const channel = await joined(turn ? stats('relay', 'relay') : stats(), { message }, turn);
                Object.assign(latest.ice, { getSelectedCandidatePair: () => null });
                if (operation === 'send') await expect(channel.send(copy, payload)).rejects.toThrow();
                if (operation === 'admission') expect(await latest.receive({ byteLength: 3, metadata: copy })).toBe(false);
                if (operation === 'delivery') latest.message(payload, copy);
                await Bun.sleep(0);
                expect(latest.sent).toHaveLength(0);
                expect(message).not.toHaveBeenCalled();
                await channel.close();
            }
        } finally { turn?.revoke(); }
    }
});

test('both locally and remotely created channels reject the next chunk after wall-clock expiry', async () => {
    for (const incoming of [false, true]) {
        const turn = grant();
        const channel = await joined(stats('relay', 'relay'), {}, turn);
        const pc = latest.connection;
        const data = incoming ? { send: pc.write } : pc.createDataChannel();
        if (incoming) pc.dispatchEvent(Object.assign(new Event('datachannel'), { channel: data }));
        data.send();
        expect(pc.write).toHaveBeenCalledTimes(1);
        const clock = jest.spyOn(Date, 'now').mockReturnValue(turn.expiresAt);
        try {
            expect(() => data.send()).toThrow('inactive TURN grant');
            expect(pc.write).toHaveBeenCalledTimes(1);
            expect(pc.closed).toHaveBeenCalledTimes(1);
        } finally { clock.mockRestore(); turn.revoke(); await channel.close(); }
    }
});

function grant(kind: TurnKind = 'self-hosted', url = 'turn:private.invalid:3478?transport=udp') {
    return createTurnGrant({
        kind, url, username: Math.floor(Date.now() / 1000 + 60) + ':synthetic',
        credential: btoa('abcdefghijklmnopqrst')
    });
}

test('a hosted relay requires a verified local relay candidate, including during pairing', async () => {
    const turn = createTurnGrant({
        kind: 'keewebx', url: 'turns:relay.example:443?transport=tcp', expiresAt: Date.now() + 60_000,
        username: 'synthetic-username', credential: 'synthetic-credential'
    });
    const onRelay = mock(() => {});
    const { transport } = rtcTransport(globalThis.RTCPeerConnection, onRelay);
    try {
        for (const report of [stats(), stats('host', 'relay'), stats('relay', 'missing')]) {
            const channel = await joined(report, {}, turn, transport);
            try {
                expect(latest.config.rtcConfig.iceTransportPolicy).toBe('relay');
                await expect(channel.send(['hello', 'key', 'challenge'])).rejects.toThrow('verified route');
                expect(latest.sent).toHaveLength(0);
            } finally { await channel.close(); }
        }
        const rejected = await joined(stats('host', 'relay'), {}, turn, transport);
        try {
            expect(await latest.receive({ byteLength: payload.length, metadata: copy })).toBe(false);
        } finally { await rejected.close(); }
        expect(onRelay).not.toHaveBeenCalled();

        for (const remote of ['prflx', 'relay']) {
            onRelay.mockClear();
            const channel = await joined(stats('relay', remote), {}, turn, transport);
            try {
                const send = latest.action.send;
                latest.action.send = async () => { throw Error('write failed'); };
                await expect(channel.send(copy, payload)).rejects.toThrow('write failed');
                expect(onRelay).not.toHaveBeenCalled();
                latest.action.send = send;
                await channel.send(copy, payload);
                await channel.send(copy, payload);
                expect(onRelay).toHaveBeenCalledTimes(1);
                expect(onRelay).toHaveBeenCalledWith();
                latest.connection.getStats = async () => stats('host', 'relay');
                await expect(channel.send(copy, payload)).rejects.toThrow('verified route');
                expect(latest.sent).toHaveLength(2);
            } finally { await channel.close(); }
        }
    } finally { turn.revoke(); }
});

test('direct path reporting waits for the first successful guarded send and cannot disrupt delivery', async () => {
    const onDirect = mock(() => { throw Error('Diagnostic listener unavailable'); });
    const { transport } = rtcTransport(globalThis.RTCPeerConnection, undefined, onDirect);
    const channel = await joined(stats(), {}, undefined, transport);
    try {
        await channel.send(['hello', 'key', 'challenge']);
        const send = latest.action.send;
        latest.action.send = async () => { throw Error('write failed'); };
        await expect(channel.send(copy, payload)).rejects.toThrow('write failed');
        expect(onDirect).not.toHaveBeenCalled();
        latest.action.send = send;
        await channel.send(copy, payload);
        await channel.send(copy, payload);
        expect(onDirect).toHaveBeenCalledTimes(1);
        expect(onDirect).toHaveBeenCalledWith();
    } finally { await channel.close(); }
});

test('direct and custom relay traffic never reports use of the hosted relay', async () => {
    const onRelay = mock(() => {});
    const { transport } = rtcTransport(globalThis.RTCPeerConnection, onRelay);
    for (const turn of [undefined, grant(), grant('third-party')]) {
        const channel = await joined(turn ? stats('relay', 'relay') : stats(), {}, turn, transport);
        try {
            await channel.send(copy, payload);
            expect(onRelay).not.toHaveBeenCalled();
        } finally { await channel.close(); turn?.revoke(); }
    }
});

test('both custom TURN grant kinds add one server and allow direct or fully identified relayed paths', async () => {
    const seen: string[] = [];
    const off = rtcDiagnostics.subscribe(value => seen.push(JSON.stringify(value)));
    try {
        for (const kind of ['self-hosted', 'third-party'] as const) {
            const turn = grant(kind, kind === 'third-party' ? 'turns:private.invalid:443?transport=tcp' : undefined);
            const channel = await joined(stats(), {}, turn);
            try {
                const servers = latest.config.rtcConfig.iceServers!;
                expect(latest.config.trickleIce).toBe(false);
                expect(servers).toHaveLength(2);
                expect(servers[0]).toEqual({ urls: address.stun[0] });
                expect(servers[1].urls).toBe(turn.url);
                expect(servers[1].username?.endsWith(':synthetic')).toBe(true);
                expect(servers[1].credential === btoa('abcdefghijklmnopqrst')).toBe(true);
                expect(latest.config.rtcConfig.iceTransportPolicy).toBeUndefined();
                expect(rtcDiagnostics.snapshot().relayAllowed).toBe(false);
                await channel.send(copy, payload);
                for (const [local, remote] of [['host', 'relay'], ['relay', 'srflx'], ['relay', 'relay']]) {
                    latest.connection.getStats = async () => stats(local, remote);
                    latest.ice.dispatchEvent(new Event('selectedcandidatepairchange'));
                    await channel.send(copy, payload);
                    expect(await latest.receive({ byteLength: payload.length, metadata: copy })).toBe(true);
                    expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'relay', local, remote, relayAllowed: true });
                }
                latest.connection.getStats = async () => stats();
                await channel.send(copy, payload);
                expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'direct', relayAllowed: false });
                expect(latest.sent).toHaveLength(5);
            } finally { await channel.close(); turn.revoke(); }
        }
        expect(seen.join('')).not.toMatch(/private|synthetic|credential|YWJj|turn:|192\.0/);
    } finally { off(); }
});

test('a selected local TURN URL must agree with the grant when the browser reports one', async () => {
    const turn = grant();
    try {
        const report = stats('relay', 'host');
        const local = report.get('local')!;
        local.url = 'turn:PRIVATE.invalid?transport=udp';
        const channel = await joined(report, {}, turn);
        try {
            await channel.send(copy, payload);
            expect(latest.sent).toHaveLength(1);
        } finally { await channel.close(); }
        for (const url of ['turn:other.invalid:3478?transport=udp', 'turn:private.invalid:3478?transport=tcp',
            'turn:private.invalid:3480?transport=udp', 'invalid']) {
            local.url = url;
            const blocked = await joined(report, {}, turn);
            try {
                Object.assign(latest.ice, {
                    getSelectedCandidatePair: () => ({ local: { type: 'relay' }, remote: { type: 'host' } })
                });
                await expect(blocked.send(copy, payload)).rejects.toThrow('verified route');
                expect(latest.sent).toHaveLength(0);
                expect(rtcDiagnostics.snapshot()).toMatchObject({ relayAllowed: false, failure: 'unverified' });
            } finally { await blocked.close(); }
        }
    } finally { turn.revoke(); }
});

test('consent does not authorize partial, missing or contradictory candidate pairs', async () => {
    const turn = grant();
    try {
        for (const [local, remote] of [['relay', 'missing'], ['missing', 'relay'], ['missing', 'host'], ['host', 'relay']]) {
            const channel = await joined(stats(local, remote), {}, turn);
            try {
                if (local === 'host') Object.assign(latest.ice, {
                    getSelectedCandidatePair: () => ({ local: { type: 'relay' }, remote: { type: 'host' } })
                });
                await expect(channel.send(copy, payload)).rejects.toThrow('verified route');
                expect(latest.sent).toHaveLength(0);
                expect(rtcDiagnostics.snapshot()).toMatchObject({ relayAllowed: false, failure: 'unverified' });
            } finally { await channel.close(); }
        }
        const channel = await joined(new Map(), {}, turn);
        await expect(channel.send(['hello', 'key', 'challenge'])).rejects.toThrow('verified route');
        expect(latest.sent).toHaveLength(0);
        await channel.close();
    } finally { turn.revoke(); }
});

test('diagnostics distinguish concurrent direct and authorized TURN paths from permission alone', async () => {
    const turn = grant();
    const direct = await joined(stats('host', 'host'), {}, turn);
    try {
        expect(rtcDiagnostics.snapshot().route).toBe('direct');
        const relayed = await joined(stats('relay', 'host'), {}, turn);
        try {
            expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'mixed', relayAllowed: true, hasUnverifiedPath: false });
            const pending = await joined(new Map(), {}, turn);
            try {
                expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'mixed', relayAllowed: true, hasUnverifiedPath: true });
            } finally { await pending.close(); }
            expect(rtcDiagnostics.snapshot().hasUnverifiedPath).toBe(false);
        } finally { await relayed.close(); }
        expect(rtcDiagnostics.snapshot().route).toBe('direct');
    } finally { turn.revoke(); await direct.close(); }
});

test('a grant cannot authorize another room and mixed relay diagnostics stay conservative', async () => {
    const turn = grant();
    const first = await joined(stats('host', 'relay'), {}, turn);
    const other = await joined(stats('host', 'relay'));
    try {
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'relay', relayAllowed: false });
        await expect(other.send(copy, payload)).rejects.toThrow('direct route');
        expect(rtcDiagnostics.snapshot().relayAllowed).toBe(true);
        await first.send(copy, payload);
        turn.revoke();
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'idle', relayAllowed: false });
    } finally { turn.revoke(); await first.close(); await other.close(); }
});

test('a room accepts only the configured STUN addresses without credentials', async () => {
    const channel = trystero.open(address, events);
    const { connection, config } = latest;
    try {
        connection.setConfiguration({ iceServers: [{ urls: [address.stun[0]], username: '', credential: '' }] });
        for (const server of [
            { urls: 'stun:other.invalid' },
            { urls: [address.stun[0], 'stun:other.invalid'] },
            { urls: address.stun[0], username: 'unexpected' },
            { urls: address.stun[0], credential: 'unexpected' }
        ]) {
            expect(() => connection.setConfiguration({ iceServers: [server] })).toThrow();
            expect(() => new config.rtcPolyfill({ iceServers: [server] })).toThrow();
        }
        expect(connection.closed).not.toHaveBeenCalled();
    } finally { await channel.close(); }
});

test('a missing, substituted or extra TURN endpoint or stale credentials block even a direct pair', async () => {
    const turn = grant();
    try {
        for (const change of ['none', 'missing', 'extra', 'replacement', 'credentials', 'unreadable']) {
            const channel = await joined(stats(), {}, change === 'none' ? undefined : turn);
            const original = latest.config.rtcConfig.iceServers!.at(-1)!;
            const other = 'turns:other.invalid:443?transport=tcp';
            latest.connection.getConfiguration = () => {
                if (change === 'unreadable') throw Error('private');
                const urls = change === 'extra' ? [turn.url, other] : change === 'credentials' ? turn.url : other;
                return { iceServers: change === 'missing' ? [] : [{ ...original, urls,
                    credential: change === 'credentials' ? 'stale' : original.credential }] };
            };
            await expect(channel.send(['hello', 'key', 'challenge'])).rejects.toThrow();
            expect(latest.sent).toHaveLength(0);
            expect(latest.connection.closed).toHaveBeenCalledTimes(1);
            expect(latest.leave).toHaveBeenCalledTimes(1);
            await channel.close();
        }
    } finally { turn.revoke(); }
});

test('a deferred payload checks its storage grant after route selection before vendor dispatch', async () => {
    const channel = await joined(stats());
    try {
        let selected = false;
        latest.connection.getStats = async () => {
            selected = true;
            return stats();
        };
        await expect(channel.send(copy, payload, async () => {
            expect(selected).toBe(true);
            throw Error('grant revoked');
        })).rejects.toThrow('grant revoked');
        expect(latest.sent).toHaveLength(0);
    } finally { await channel.close(); }
});

test('a route cannot exchange grants during a read or change ICE servers while stats are pending', async () => {
    const turn = grant();
    const replacement = grant('third-party');
    try {
        const route = { ...address, turn };
        const message = mock(async () => {});
        const channel = trystero.open(route, { ...events, message });
        latest.connection.getStats = async () => stats('relay', 'relay');
        latest.join();
        await Bun.sleep(0);
        route.turn = replacement;
        latest.message(payload, copy);
        await Bun.sleep(0);
        expect(message).not.toHaveBeenCalled();
        expect(latest.leave).toHaveBeenCalledTimes(1);
        await channel.close();

        const second = await joined(stats(), {}, turn);
        const pending = second.send(copy, payload);
        latest.connection.getConfiguration = () => ({ iceServers: [] });
        await expect(pending).rejects.toThrow();
        expect(latest.sent).toHaveLength(0);
        expect(latest.leave).toHaveBeenCalledTimes(1);
        await second.close();
    } finally { turn.revoke(); replacement.revoke(); }
});

test('revocation synchronously closes outstanding offers and rejects vendor ICE overrides', async () => {
    const turn = grant();
    const channel = trystero.open({ ...address, turn }, events, 'bundled');
    try {
        const Peer = latest.config.rtcPolyfill;
        expect(() => new Peer({ iceServers: [] })).toThrow();
        const offer = new Peer(latest.config.rtcConfig);
        expect(() => offer.setConfiguration({ iceServers: [] })).toThrow('missing ICE server');
        turn.revoke();
        expect(offer.closed).toHaveBeenCalledTimes(1);
        expect(latest.connection.closed).toHaveBeenCalledTimes(1);
        expect(latest.leave).toHaveBeenCalledTimes(1);
        expect(() => new Peer(latest.config.rtcConfig)).toThrow();
        expect(() => trystero.open({ ...address, turn }, events)).toThrow();
    } finally {
        turn.revoke();
        await channel.close();
    }
});

test('revoking a shared grant aborts pending stats and a chunked send in different rooms synchronously', async () => {
    const turn = grant();
    const first = await joined(stats('relay', 'relay'), {}, turn);
    const a = latest;
    const second = await joined(stats(), {}, turn);
    const b = latest;
    try {
        a.connection.getStats = () => new Promise(() => {});
        const admission = a.receive({ byteLength: payload.length, metadata: copy });
        let signal: AbortSignal | undefined;
        b.action.send = async (_, options) => {
            signal = options.signal;
            return new Promise<void>((_, reject) => signal?.addEventListener('abort', () => reject(Error('aborted'))));
        };
        const sending = second.send(copy, payload);
        await Bun.sleep(0);
        expect(signal?.aborted).toBe(false);
        turn.revoke();
        expect(signal?.aborted).toBe(true);
        expect(a.connection.closed).toHaveBeenCalledTimes(1);
        expect(b.connection.closed).toHaveBeenCalledTimes(1);
        expect(a.leave).toHaveBeenCalledTimes(1);
        expect(b.leave).toHaveBeenCalledTimes(1);
        expect(await admission).toBe(false);
        await expect(sending).rejects.toThrow('aborted');
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'idle', relayAllowed: false });
    } finally { turn.revoke(); await first.close(); await second.close(); }
});

test('expiry ends a passive listener and a direct peer even without a route change', async () => {
    jest.useFakeTimers();
    const turn = grant();
    const passive = trystero.open({ ...address, turn }, events, 'passive');
    const listener = latest;
    const channel = trystero.open({ ...address, turn }, events);
    try {
        latest.connection.getStats = async () => stats();
        latest.join();
        for (let i = 0; i < 12; i++) await Promise.resolve();
        expect(rtcDiagnostics.snapshot().route).toBe('direct');
        jest.advanceTimersByTime(61000);
        expect(turn.signal.aborted).toBe(true);
        expect(listener.leave).toHaveBeenCalledTimes(1);
        expect(latest.connection.closed).toHaveBeenCalledTimes(1);
        expect(await latest.receive({ byteLength: 1 })).toBe(false);
        await expect(channel.send(copy, payload)).rejects.toThrow();
    } finally { turn.revoke(); await passive.close(); await channel.close(); jest.useRealTimers(); }
});

test('revocation during the vendor leave grace period stops the peer before leave resolves', async () => {
    const turn = grant();
    const channel = await joined(stats('relay', 'relay'), {}, turn);
    let finish!: () => void;
    latest.leave.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    const leaving = channel.close();
    try {
        expect(latest.connection.closed).not.toHaveBeenCalled();
        turn.revoke();
        expect(latest.connection.closed).toHaveBeenCalledTimes(1);
        expect(latest.leave).toHaveBeenCalledTimes(1);
    } finally { finish(); await leaving; turn.revoke(); }
});

test('a suspended tab rechecks expiry at delivery even when the timer has not fired', async () => {
    const turn = grant();
    const message = mock(async () => {});
    const channel = await joined(stats('relay', 'host'), { message }, turn);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(turn.expiresAt);
    try {
        latest.message(payload, copy);
        await Promise.resolve();
        expect(turn.signal.aborted).toBe(true);
        expect(latest.connection.closed).toHaveBeenCalledTimes(1);
        expect(message).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); turn.revoke(); await channel.close(); }
});

test('WebRTC unavailability is reported and prevents discovery from opening', () => {
    Reflect.deleteProperty(globalThis, 'RTCPeerConnection');
    expect(rtcDiagnostics.snapshot().webrtc).toBe(false);
    expect(() => trystero.open(address, events)).toThrow('WebRTC unavailable');
    expect(rtcDiagnostics.snapshot().discovery).toBe('idle');
});

test('a peer owned by another room is rejected before the handshake even with identical credentials', async () => {
    const turn = grant();
    const first = await joined(stats(), {}, turn);
    const owner = latest;
    const connected = mock(async () => {});
    const second = trystero.open({ ...address, room: nonce(), turn }, { ...events, connected });
    try {
        latest.peer.connection = owner.connection;
        latest.join();
        await Bun.sleep(0);
        expect(connected).not.toHaveBeenCalled();
        expect(latest.leave).toHaveBeenCalledTimes(1);
        expect(owner.connection.closed).not.toHaveBeenCalled();
        await first.send(copy, payload);
        expect(owner.sent).toHaveLength(1);
    } finally { turn.revoke(); await first.close(); await second.close(); }
});

test('revocation from the first diagnostics notification cannot race room setup or peer join', async () => {
    for (const stage of ['discovering', 'joined']) {
        const turn = grant();
        const connected = mock(async () => {});
        const off = rtcDiagnostics.subscribe(status => {
            if (stage === 'discovering' ? status.discovery === 'connecting' : status.route === 'unknown') turn.revoke();
        });
        const channel = trystero.open({ ...address, turn }, { ...events, connected });
        try {
            latest.join();
            await Bun.sleep(0);
            expect(turn.signal.aborted).toBe(true);
            expect(connected).not.toHaveBeenCalled();
            expect(latest.connection.closed).toHaveBeenCalledTimes(1);
            expect(latest.leave).toHaveBeenCalledTimes(1);
            expect(rtcDiagnostics.snapshot()).toMatchObject({ discovery: 'idle', relayAllowed: false });
        } finally { off(); turn.revoke(); await channel.close(); }
    }
});
