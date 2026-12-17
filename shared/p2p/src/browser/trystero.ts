import { getRelaySockets, joinRoom } from 'trystero';
import { check, isDigest } from '@keewebx/crypto';
import { maxBytes, type Network, type PairTransport, turnServer, validateNetwork } from '../transport';
import { createRtcDiagnostics } from './rtc-diagnostics';
import { observeRoute } from './rtc-route';

const monitor = createRtcDiagnostics();
export const rtcDiagnostics = monitor.diagnostics;

// Direct-only pairing can proceed without stats. Catalog names and sync
// metadata need the same protection as bytes.
function pairingFrame(frame: unknown) {
    if (!Array.isArray(frame)) return false;
    return (frame[0] === 'hello' && frame.length === 3) || (frame[0] === 'proof' && frame.length === 2) ||
        (frame[0] === 'data' && (frame[3] === 'saved' && frame.length === 4 ||
            (frame[3] === 'approve' || frame[3] === 'join') && frame.length === 5));
}

function binding(description: RTCSessionDescription | null) {
    const fingerprint = description?.sdp.match(/^a=fingerprint:sha-256 ([a-f0-9:]+)\r?$/im)?.[1]
        .replace(/:/g, '').toLowerCase();
    check(isDigest(fingerprint), 'no direct channel binding');
    return fingerprint;
}

// Trystero merges multiple ICE options and may have outstanding offers that
// aren't visible in room.getPeers(). Own the constructor and peers per room.
function createRoomIce(network: Network, signal: AbortSignal, notify?: () => void) {
    check(typeof RTCPeerConnection === 'function', 'WebRTC unavailable');
    const { turn } = network;
    const peers = new Set<RTCPeerConnection>();
    const iceServers: RTCIceServer[] = network.stun.map(urls => ({ urls }));
    if (turn) iceServers.push(turnServer(turn));

    function verify(config: RTCConfiguration) {
        check(!signal.aborted && network.turn === turn, 'ICE policy changed');
        // Re-read the live grant even for direct traffic in a TURN-enabled room.
        const expected = turn && turnServer(turn);
        let found = false;
        for (const server of config.iceServers ?? []) {
            for (const url of [server.urls].flat()) {
                if (/^stun:/i.test(url)) continue;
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
            try {
                verify(this.getConfiguration());
            } catch {
                super.close();
                throw Error('unverified ICE configuration');
            }
            peers.add(this);
            // A local offer alone doesn't establish that a peer is present.
            if (notify) this.addEventListener('signalingstatechange', () => {
                if (!reported && this.remoteDescription) {
                    reported = true;
                    notify();
                }
            }, { signal });
        }
        override setConfiguration(config: RTCConfiguration = {}) {
            verify(config);
            super.setConfiguration(config);
        }
        override close() {
            peers.delete(this);
            super.close();
        }
    }
    return {
        turn,
        rtcConfig: { iceServers },
        rtcPolyfill: RoomPeer,
        checkPeer(pc?: RTCPeerConnection) {
            if (pc) check(peers.has(pc), 'unexpected peer connection');
            verify(pc ? pc.getConfiguration() : { iceServers });
        },
        stop() {
            for (const pc of peers) {
                try { pc.close(); } catch { /* Keep tearing down the other offers and the room. */ }
            }
            peers.clear();
        }
    };
}

// Keep all vendor types, peer IDs, ICE configuration and SDP inside this adapter.
export const trystero: PairTransport = {
    open(route, events, mode) {
        validateNetwork(route);
        check(isDigest(route.secret) && isDigest(route.room), 'route');
        const abort = new AbortController();
        let relayCheck: ReturnType<typeof setTimeout> | undefined;
        let negotiating = false;
        let target = '';
        let connection: RTCPeerConnection;
        let local = '', remote = '';
        let path: ReturnType<typeof observeRoute>;
        let queue = Promise.resolve();
        const ice = createRoomIce(route, abort.signal, events.negotiating && (() => enqueue(async () => {
            negotiating = true;
            clearTimeout(relayCheck);
            if (!target) events.negotiating?.();
        })));
        const { turn, rtcPolyfill, rtcConfig } = ice;
        const room = joinRoom({
            appId: 'keewebx-pair-v1',
            password: route.secret,
            // Keep the relay candidate with its offer or answer. Sending it
            // separately can leave one browser waiting for the only usable route.
            trickleIce: !mode && !turn,
            passive: mode === 'passive',
            rtcPolyfill,
            relayConfig: { urls: route.relays },
            rtcConfig
        }, route.room);
        const action = room.makeAction('sync');
        const relays = new Set(route.relays.map(url => new URL(url).href));
        const online = () => Object.values(getRelaySockets()).some(socket =>
            socket.readyState === 1 && relays.has(socket.url));
        const diagnostics = monitor.open(online, abort.signal);
        function configurationCurrent() {
            if (abort.signal.aborted) return false;
            try {
                ice.checkPeer(connection);
                return true;
            } catch {
                invalidate();
                return false;
            }
        }
        function currentPeer() {
            if (!target || !configurationCurrent()) return false;
            const peer = room.getPeers()[target];
            if (!peer?.direct || peer.connection !== connection) return false;
            try {
                return binding(connection.localDescription) === local && binding(connection.remoteDescription) === remote;
            } catch { return false; }
        }
        function invalidate() {
            if (abort.signal.aborted) ice.stop();
            else void close(Error('ICE policy changed'), true);
        }
        async function close(error?: unknown, immediate = false) {
            if (abort.signal.aborted) return;
            clearTimeout(relayCheck);
            abort.abort();
            // Keep listening during Trystero's leave grace period in case the
            // runtime starts closing this room just before revoking its grant.
            if (immediate || turn?.signal.aborted) ice.stop();
            try {
                events.closed(error);
            } finally {
                try { await room.leave(); } finally {
                    turn?.signal.removeEventListener('abort', invalidate);
                    if (turn) ice.stop();
                }
            }
        }
        turn?.signal.addEventListener('abort', invalidate, { once: true });
        function enqueue(task: () => Promise<void>) {
            queue = queue.then(async () => {
                if (!abort.signal.aborted) await task();
            }).catch(close);
        }
        room.onError(({ code }) => {
            if (target || abort.signal.aborted) return;
            if (code === 'relay-failed') {
                if (negotiating) return;
                // Trystero retries failed sockets itself. Don't abandon a working
                // room on a transient startup error, or count another app's socket.
                clearTimeout(relayCheck);
                relayCheck = setTimeout(() => enqueue(async () => {
                    if (!target && !negotiating && !online()) {
                        diagnostics.failed('discovery');
                        events.unreachable?.('relay');
                    }
                }), 4500);
            } else if (code === 'peer-connect-failed') {
                enqueue(async () => {
                    if (!target) {
                        diagnostics.failed('ice');
                        events.unreachable?.('peer');
                    }
                });
            }
        }, { signal: abort.signal });
        action.onReceive(ctx => {
            if (!configurationCurrent() || ctx.byteLength > maxBytes) return false;
            if (ctx.metadata === undefined) return true;
            // Trystero asks before accepting a chunked binary transfer.
            if (!target || ctx.peerId !== target) return false;
            return path.requireRoute(currentPeer).catch(() => false);
        });
        room.onPeerJoin(({ peerId }) => enqueue(async () => {
            check(!target, 'already connected');
            const peer = room.getPeers()[peerId];
            check(peer?.direct && peer.connection, 'direct channel required');
            clearTimeout(relayCheck);
            target = peerId;
            connection = peer.connection;
            if (!configurationCurrent()) return;
            diagnostics.observe({ route: 'unknown', local: 'unknown', remote: 'unknown' });
            if (abort.signal.aborted) return;
            path = observeRoute(connection, abort.signal, diagnostics.observe, reason => {
                diagnostics.failed(reason);
                void close(Error(turn ? 'verified route required' : 'direct route required'), true);
            }, { allowRelay: !!turn, isCurrent: configurationCurrent });
            local = binding(connection.localDescription);
            remote = binding(connection.remoteDescription);
            // One ICE restart during the transport's disconnect grace period.
            // Further failures use a fresh, authenticated session with backoff.
            let attempted = false;
            connection.addEventListener('iceconnectionstatechange', () => {
                if (abort.signal.aborted || attempted || connection.iceConnectionState !== 'disconnected') return;
                attempted = true;
                try {
                    events.checkCurrent?.();
                    check(currentPeer() && connection.signalingState === 'stable', 'channel changed');
                    connection.restartIce();
                } catch { void close(Error('ICE interrupted')); }
            }, { signal: abort.signal });
            await events.connected(local, remote);
        }));
        action.onMessage((data, { peerId, metadata }) => enqueue(async () => {
            check(target && peerId === target, 'unknown sender');
            const deliver = () => {
                check(currentPeer(), 'closed');
                if (metadata === undefined) return events.message(data);
                check(data instanceof Uint8Array, 'binary');
                return events.message(metadata, data);
            };
            if (!turn && metadata === undefined && pairingFrame(data)) return deliver();
            return path.requireRoute(deliver);
        }));
        room.onPeerLeave(({ peerId }) => {
            if (peerId === target) {
                diagnostics.failed('interrupted');
                void close();
            }
        });
        return {
            async send(frame, bytes) {
                check(currentPeer(), 'closed');
                const opts = { target, signal: abort.signal };
                if (!turn && !bytes && pairingFrame(frame)) return action.send(frame, opts);
                return path.send(() => {
                    check(currentPeer(), 'closed');
                    return bytes ? action.send(bytes, { ...opts, metadata: frame }) : action.send(frame, opts);
                });
            },
            close
        };
    }
};
