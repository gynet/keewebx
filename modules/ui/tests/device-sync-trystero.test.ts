import { expect, jest, mock, test } from 'bun:test';
import { nonce } from '../../vault/src/comp/device-sync/identity';
import type { ChannelEvents } from '../../vault/src/comp/device-sync/transport';

const address = { room: nonce(), secret: nonce(), relays: ['wss://example.org'], stun: ['stun:example.org'] };
const description = () => ({ sdp: 'a=fingerprint:sha-256 ' + nonce().match(/../g)!.join(':') + '\r\n' });
function room(config: { trickleIce: boolean; passive: boolean; rtcConfig: RTCConfiguration;
    rtcPolyfill?: typeof RTCPeerConnection; relayConfig: { urls: string[] } }) {
    let error!: (event: { code: string }) => void;
    let joined!: (event: { peerId: string }) => void;
    const connection = { localDescription: description(), remoteDescription: description() };
    return {
        config, fail(code: string) { error({ code }); }, join() { joined({ peerId: 'a' }); },
        onError(handler: typeof error) { error = handler; },
        onPeerJoin(handler: typeof joined) { joined = handler; },
        onPeerLeave() {}, async leave() {},
        getPeers: () => ({ a: { direct: true, connection } }),
        makeAction: () => ({ onMessage() {}, onReceive() {} })
    };
}
let latest: ReturnType<typeof room>;
let sockets: Record<string, { readyState: number; url: string }> = {};
mock.module('trystero', () => ({
    joinRoom: (config: Parameters<typeof room>[0]) => latest = room(config),
    getRelaySockets: () => sockets
}));
const { trystero } = await import('../src/extensions/core/device-sync/trystero');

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
