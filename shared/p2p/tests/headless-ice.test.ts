import { expect, test } from 'bun:test';
import { RTCPeerConnection as Peer } from 'werift';
import { headlessPeer } from '../src/browser/headless';
import { createRoomIce } from '../src/browser/rtc-config';
import { createTurnGrant } from '../src/turn';

// Exercise the native implementation without gathering candidates or contacting
// any service. Werift calls setConfiguration during construction as well.
test('the native ICE agent receives the hosted TLS relay and enforces relay-only gathering', () => {
    const username = 'synthetic-username', credential = 'synthetic-credential';
    const turn = createTurnGrant({
        kind: 'keewebx', url: 'turns:relay.example:443?transport=tcp', expiresAt: Date.now() + 60_000,
        username, credential
    });
    const room = createRoomIce({ relays: ['wss://example.org'], stun: [], turn },
        new AbortController().signal, undefined, headlessPeer);
    try {
        const peer = new room.rtcPolyfill(room.rtcConfig);
        peer.createDataChannel('fixture');
        const native = peer as unknown as Peer;
        const agent = native.sctp!.transport.iceTransport.connection;
        expect(agent.options.forceTurn).toBe(true);
        expect(agent.turnServers?.length).toBe(1);
        const server = agent.turnServers![0];
        expect(server.address).toEqual(['relay.example', 443]);
        expect(server.transport).toBe('tls');
        expect(server.username === username && server.password === credential).toBe(true);
        expect(() => peer.setConfiguration({ ...room.rtcConfig, iceTransportPolicy: 'all' })).toThrow();
        room.checkPeer(peer);
    } finally {
        room.stop();
        turn.revoke();
    }
});

for (const url of ['turns:relay.example:443?transport=tcp', 'turn:relay.example:3478?transport=udp']) {
    test('native ICE preserves the live grant through configuration readback for ' + url, async () => {
        const username = Math.floor(Date.now() / 1000 + 120) + ':fixture';
        const credential = btoa('abcdefghijklmnopqrst');
        const turn = createTurnGrant({ kind: 'third-party', url, username, credential });
        const room = createRoomIce({ relays: ['wss://example.org'], stun: [], turn },
            new AbortController().signal, undefined, headlessPeer);
        try {
            const config: RTCConfiguration = { ...room.rtcConfig, iceTransportPolicy: 'relay' };
            const peer = new room.rtcPolyfill(config);
            room.checkPeer(peer);
            const snapshot = peer.getConfiguration();
            expect(snapshot.iceTransportPolicy).toBe('relay');
            const [server] = snapshot.iceServers!;
            expect(server.username === username && server.credential === credential).toBe(true);
            expect(Object.keys(server)).toEqual(['urls']);
            expect(JSON.stringify(snapshot.iceServers)).toBe(JSON.stringify([{ urls: url }]));
            server.urls = 'turn:other.example:3478?transport=udp';
            expect(peer.getConfiguration().iceServers![0].urls).toBe(url);
            expect(() => peer.setConfiguration({ ...config, iceServers: [{ urls: url }] })).toThrow();
            peer.setConfiguration(config);
            room.checkPeer(peer);

            const channel = peer.createDataChannel('fixture');
            expect(peer.sctp?.transport.iceTransport.getSelectedCandidatePair()).toBeNull();
            const stats = await peer.getStats();
            expect([...stats.values()].some(row => row.type === 'transport')).toBe(true);
            turn.revoke();
            expect(() => server.credential).toThrow('inactive TURN grant');
            expect(() => room.checkPeer(peer)).toThrow('inactive TURN grant');
            expect(() => channel.send('fixture')).toThrow('inactive TURN grant');
        } finally {
            room.stop();
            turn.revoke();
        }
    });
}
