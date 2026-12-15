import { expect, mock, test } from 'bun:test';
import { nonce } from '../../vault/src/comp/device-sync/identity';
import type { ChannelEvents } from '../../vault/src/comp/device-sync/transport';

const address = { room: nonce(), secret: nonce(), relays: ['wss://example.org'], stun: ['stun:example.org'] };
const description = () => ({ sdp: 'a=fingerprint:sha-256 ' + nonce().match(/../g)!.join(':') + '\r\n' });
function room(config: { trickleIce: boolean; passive: boolean; rtcConfig: RTCConfiguration; relayConfig: { urls: string[] } }) {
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
mock.module('trystero', () => ({ joinRoom: (config: Parameters<typeof room>[0]) => latest = room(config) }));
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
    expect(log).toEqual(['relay', 'peer', 'connected']);
    await channel.close();
    latest.fail('peer-connect-failed');
    await Bun.sleep(0);
    expect(log).toEqual(['relay', 'peer', 'connected', 'closed']);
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
