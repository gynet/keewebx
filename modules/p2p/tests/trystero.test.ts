import { expect, jest, mock, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import type { ChannelEvents } from '@keewebx/p2p/transport';
import type { ActionReceiveContext, SendOptions } from 'trystero';

const address = { room: nonce(), secret: nonce(), relays: ['wss://example.org'], stun: ['stun:example.org'] };
const description = () => ({ sdp: 'a=fingerprint:sha-256 ' + nonce().match(/../g)!.join(':') + '\r\n' });
function room(config: { trickleIce: boolean; passive: boolean; rtcConfig: RTCConfiguration;
    rtcPolyfill?: typeof RTCPeerConnection; relayConfig: { urls: string[] } }) {
    let error!: (event: { code: string }) => void;
    let joined!: (event: { peerId: string }) => void;
    let message!: (data: unknown, ctx: { peerId: string; metadata?: unknown }) => void;
    let receive!: (ctx: Partial<ActionReceiveContext>) => boolean | Promise<boolean>;
    const ice = new EventTarget();
    const connection = Object.assign(new EventTarget(), {
        localDescription: description(), remoteDescription: description(),
        sctp: { transport: { iceTransport: ice } },
        getStats: async (): Promise<RTCStatsReport> => new Map()
    });
    const peer = { direct: true, connection };
    const sent: SendOptions[] = [];
    const action = {
        onReceive(handler: typeof receive) { receive = handler; },
        onMessage(handler: typeof message) { message = handler; },
        async send(_data: unknown, options: SendOptions) { sent.push(options); }
    };
    return {
        peer, ice, sent, action, connection,
        receive: (ctx: Partial<ActionReceiveContext>) => receive({ peerId: 'a', ...ctx }),
        message: (data: unknown, metadata?: unknown) => message(data, { peerId: 'a', metadata }),
        config, fail(code: string) { error({ code }); }, join() { joined({ peerId: 'a' }); },
        onError(handler: typeof error) { error = handler; },
        onPeerJoin(handler: typeof joined) { joined = handler; },
        onPeerLeave() {}, async leave() {},
        getPeers: () => ({ a: peer }),
        makeAction: () => action
    };
}
let latest: ReturnType<typeof room>;
let sockets: Record<string, { readyState: number; url: string }> = {};
mock.module('trystero', () => ({
    joinRoom: (config: Parameters<typeof room>[0]) => latest = room(config),
    getRelaySockets: () => sockets
}));
const { trystero, rtcDiagnostics } = await import('../src/browser/trystero');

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

test('a local offer is not evidence of discovery, and a remote description survives a pending relay warning', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
    Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, value: class extends EventTarget {} });
    jest.useFakeTimers();
    const log: string[] = [];
    try {
        const channel = trystero.open(address, {
            negotiating() { log.push('found'); }, unreachable(reason) { log.push(reason); },
            async connected() {}, async message() {}, closed() {}
        });
        const peer = new latest.config.rtcPolyfill!();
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
        if (original) Object.defineProperty(globalThis, 'RTCPeerConnection', original);
        else Reflect.deleteProperty(globalThis, 'RTCPeerConnection');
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
async function joined(report = stats(), overrides: Partial<ChannelEvents> = {}) {
    const channel = trystero.open(address, { ...events, ...overrides });
    latest.connection.getStats = async () => report;
    latest.join();
    await Bun.sleep(0);
    return channel;
}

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

test('ICE changes invalidate pending samples and abort a chunked send immediately', async () => {
    const first = await joined();
    try {
        let finish!: (report: RTCStatsReport) => void;
        latest.connection.getStats = () => new Promise(resolve => { finish = resolve; });
        const pending = first.send(copy, payload);
        latest.connection.getStats = async () => stats('relay');
        latest.ice.dispatchEvent(new Event('selectedcandidatepairchange'));
        finish(stats());
        await expect(pending).rejects.toThrow('direct route');
        expect(latest.sent).toHaveLength(0);
    } finally { await first.close(); }

    const second = await joined();
    try {
        let signal: AbortSignal | undefined;
        latest.action.send = async (_, options) => {
            signal = options.signal;
            return new Promise<void>((_, reject) => signal?.addEventListener('abort', () => reject(Error('aborted'))));
        };
        const pending = second.send(copy, payload);
        await Bun.sleep(0);
        expect(signal?.aborted).toBe(false);
        latest.ice.dispatchEvent(new Event('selectedcandidatepairchange'));
        expect(signal?.aborted).toBe(true);
        await expect(pending).rejects.toThrow('aborted');
    } finally { await second.close(); }
});

test('diagnostics aggregate joined paths, scope discovery and expose only redacted fields', async () => {
    const seen: string[] = [];
    const off = rtcDiagnostics.subscribe(() => seen.push(JSON.stringify(rtcDiagnostics.snapshot())));
    sockets = { other: { url: 'wss://private.invalid/', readyState: 1 } };
    const first = await joined();
    const standby = trystero.open(address, events, 'passive');
    try {
        expect(rtcDiagnostics.snapshot()).toEqual({ webrtc: false, discovery: 'connecting',
            route: 'direct', local: 'host', remote: 'prflx', failure: null });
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
        latest.peer.connection = Object.assign(new EventTarget(), { ...latest.connection });
        await expect(pending).rejects.toThrow('closed');
        expect(latest.sent).toHaveLength(0);
        expect(await latest.receive({ byteLength: payload.length, metadata: copy })).toBe(false);
    } finally { await channel.close(); }
});

test('a transient disconnect tries ICE once and never reuses another channel binding', async () => {
    const current = mock(() => {});
    const channel = await joined(stats(), { checkCurrent: current });
    let attempts = 0;
    const pc = Object.assign(latest.connection, {
        iceConnectionState: 'disconnected', signalingState: 'stable', restartIce() { attempts++; }
    });
    for (let i = 0; i < 2; i++) pc.dispatchEvent(new Event('iceconnectionstatechange'));
    expect(attempts).toBe(1);
    expect(current).toHaveBeenCalledTimes(1);
    pc.iceConnectionState = 'connected';
    pc.remoteDescription = description();
    await expect(channel.send(copy, payload)).rejects.toThrow();
    expect(latest.sent).toHaveLength(0);
    await channel.close();
});

test('a revoked grant closes the channel before ICE can be restarted', async () => {
    const closed = mock(() => {});
    const channel = await joined(stats(), { checkCurrent() { throw Error('revoked'); }, closed });
    const restartIce = mock(() => {});
    const pc = Object.assign(latest.connection, {
        iceConnectionState: 'disconnected', signalingState: 'stable', restartIce
    });
    pc.dispatchEvent(new Event('iceconnectionstatechange'));
    expect(restartIce).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalledTimes(1);
    await channel.close();
});
