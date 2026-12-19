import { check } from '@keewebx/crypto';
import { checkTurn, type Network, type TurnGrant, turnServer } from '../transport';

// Trystero can wait for receipt permission or a writable buffer between
// chunks. Timers may stall in a suspended tab. Check each actual write on
// this room's channels, without changing the global WebRTC prototypes.
function guardWrites(channel: RTCDataChannel, grant: TurnGrant) {
    const write = channel.send;
    Object.defineProperty(channel, 'send', {
        value(data: unknown) {
            checkTurn(grant);
            return Reflect.apply(write, channel, [data]);
        }
    });
}

// Trystero merges multiple ICE options and may have outstanding offers that
// aren't visible in room.getPeers(). Own the constructor and peers per room.
export function createRoomIce(network: Network, signal: AbortSignal, notify?: () => void,
    RTCPeerConnection = globalThis.RTCPeerConnection) {
    check(typeof RTCPeerConnection === 'function', 'WebRTC unavailable');
    const { turn } = network;
    const relayOnly = turn?.kind === 'keewebx';
    const peers = new Set<RTCPeerConnection>();
    const stun = new Set(network.stun.map(url => url.toLowerCase()));
    const iceServers: RTCIceServer[] = network.stun.map(urls => ({ urls }));
    if (turn) iceServers.push(turnServer(turn));

    function verify(config: RTCConfiguration) {
        check(!signal.aborted && network.turn === turn, 'ICE policy changed');
        if (relayOnly) check(config.iceTransportPolicy === 'relay', 'relay-only transport required');
        // Re-read the live grant even for direct traffic in a TURN-enabled room.
        const expected = turn && turnServer(turn);
        let found = false;
        for (const server of config.iceServers ?? []) {
            for (const url of [server.urls].flat()) {
                if (stun.has(url.toLowerCase())) {
                    check(!server.username && !server.credential, 'unexpected STUN credentials');
                    continue;
                }
                check(!found && expected && url === expected.urls && server.username === expected.username &&
                    server.credential === expected.credential, 'unexpected ICE server');
                found = true;
            }
        }
        check(!expected || found, 'missing ICE server');
    }

    let reported = false;
    class RoomPeer extends RTCPeerConnection {
        constructor(config: RTCConfiguration = {}) {
            verify(config);
            super(config);
            // A constructor wrapper that drops new.target would bypass our
            // setConfiguration and data-channel guards.
            if (!RoomPeer.prototype.isPrototypeOf(this)) {
                this.close();
                throw Error('unverified peer implementation');
            }
            peers.add(this);
            this.checkConfiguration();
            const release = () => {
                if (this.connectionState === 'failed' || this.iceConnectionState === 'failed') this.close();
            };
            this.addEventListener('connectionstatechange', release, { signal });
            this.addEventListener('iceconnectionstatechange', release, { signal });
            if (turn) this.addEventListener('datachannel', event => this.guardChannel(event.channel), { signal });
            // A local offer alone doesn't establish that a peer is present.
            if (notify) this.addEventListener('signalingstatechange', () => {
                if (!reported && this.remoteDescription) {
                    reported = true;
                    notify();
                }
            }, { signal });
        }
        private guardChannel(channel: RTCDataChannel) {
            if (turn) {
                try { guardWrites(channel, turn); }
                catch {
                    this.close();
                    throw Error('unverified data channel');
                }
            }
            return channel;
        }
        override createDataChannel(label: string, options?: RTCDataChannelInit) {
            return this.guardChannel(super.createDataChannel(label, options));
        }
        override setConfiguration(config: RTCConfiguration = {}) {
            verify(config);
            super.setConfiguration(config);
            this.checkConfiguration();
        }
        private checkConfiguration() {
            try {
                verify(this.getConfiguration());
            } catch {
                this.close();
                throw Error('unverified ICE configuration');
            }
        }
        override close() {
            if (peers.delete(this)) super.close();
        }
    }
    const rtcConfig: RTCConfiguration = { iceServers };
    if (relayOnly) rtcConfig.iceTransportPolicy = 'relay';
    return {
        turn,
        rtcConfig,
        rtcPolyfill: RoomPeer,
        checkPeer(pc?: RTCPeerConnection) {
            if (pc) check(peers.has(pc), 'unexpected peer connection');
            verify(pc ? pc.getConfiguration() : rtcConfig);
        },
        stop() {
            for (const pc of peers) {
                try { pc.close(); } catch { /* Keep tearing down the other offers and the room. */ }
            }
            peers.clear();
        }
    };
}
