import { getRelaySockets, joinRoom } from 'trystero';
import { check, isDigest } from '@keewebx/crypto';
import { maxBytes, PairTransport, validateNetwork } from '../transport';
import { createRtcDiagnostics } from './rtc-diagnostics';
import { observeRoute } from './rtc-route';

const monitor = createRtcDiagnostics();
export const rtcDiagnostics = monitor.diagnostics;

// Only the handshake and pairing confirmations may proceed without route
// evidence. Catalog names and sync metadata need the same protection as bytes.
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

// Only report progress after a remote description has been applied. Creating
// a local offer alone doesn't tell us whether the other device is present.
function observeNegotiation(signal: AbortSignal, notify: () => void) {
    let reported = false;
    return class extends RTCPeerConnection {
        constructor(config?: RTCConfiguration) {
            super(config);
            this.addEventListener('signalingstatechange', () => {
                if (!reported && this.remoteDescription) {
                    reported = true;
                    notify();
                }
            }, { signal });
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
        const room = joinRoom({
            appId: 'keewebx-pair-v1',
            password: route.secret,
            trickleIce: !mode,
            passive: mode === 'passive',
            rtcPolyfill: events.negotiating && observeNegotiation(abort.signal, () => enqueue(async () => {
                negotiating = true;
                clearTimeout(relayCheck);
                if (!target) events.negotiating?.();
            })),
            relayConfig: { urls: route.relays },
            rtcConfig: { iceServers: route.stun.map(urls => ({ urls })) }
        }, route.room);
        const action = room.makeAction('sync');
        const relays = new Set(route.relays.map(url => new URL(url).href));
        const online = () => Object.values(getRelaySockets()).some(socket =>
            socket.readyState === 1 && relays.has(socket.url));
        const diagnostics = monitor.open(online, abort.signal);
        function currentPeer() {
            if (abort.signal.aborted || !target) return false;
            const peer = room.getPeers()[target];
            if (!peer?.direct || peer.connection !== connection) return false;
            try {
                return binding(connection.localDescription) === local && binding(connection.remoteDescription) === remote;
            } catch { return false; }
        }
        async function close(error?: unknown) {
            if (abort.signal.aborted) return;
            clearTimeout(relayCheck);
            abort.abort();
            events.closed(error);
            await room.leave();
        }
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
            if (abort.signal.aborted || ctx.byteLength > maxBytes) return false;
            if (ctx.metadata === undefined) return true;
            // Trystero asks before accepting a chunked binary transfer.
            if (!target || ctx.peerId !== target) return false;
            return path.requireDirect(currentPeer).catch(() => false);
        });
        room.onPeerJoin(({ peerId }) => enqueue(async () => {
            check(!target, 'already connected');
            const peer = room.getPeers()[peerId];
            check(peer?.direct && peer.connection, 'direct channel required');
            clearTimeout(relayCheck);
            target = peerId;
            connection = peer.connection;
            diagnostics.observe({ route: 'unknown', local: 'unknown', remote: 'unknown' });
            path = observeRoute(connection, abort.signal, diagnostics.observe, reason => {
                diagnostics.failed(reason);
                void close(Error('direct route required'));
            });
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
            if (metadata === undefined && pairingFrame(data)) return deliver();
            return path.requireDirect(deliver);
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
                if (!bytes && pairingFrame(frame)) return action.send(frame, opts);
                return path.send(() => {
                    check(currentPeer(), 'closed');
                    return bytes ? action.send(bytes, { ...opts, metadata: frame }) : action.send(frame, opts);
                });
            },
            close
        };
    }
};
