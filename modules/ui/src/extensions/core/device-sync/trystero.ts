import { getRelaySockets, joinRoom } from 'trystero';
import { check, isDigest } from 'comp/device-sync/identity';
import { maxBytes, PairTransport, validateNetwork } from 'comp/device-sync/transport';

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
        if (events.unreachable) room.onError(({ code }) => {
            if (target || abort.signal.aborted) return;
            if (code === 'relay-failed') {
                if (negotiating) return;
                // Trystero retries failed sockets itself. Don't abandon a working
                // room on a transient startup error, or count another app's socket.
                clearTimeout(relayCheck);
                relayCheck = setTimeout(() => enqueue(async () => {
                    const online = Object.values(getRelaySockets()).some(socket =>
                        socket.readyState === 1 && route.relays.some(url => new URL(url).href === socket.url));
                    if (!target && !negotiating && !online) events.unreachable?.('relay');
                }), 4500);
            } else if (code === 'peer-connect-failed') {
                enqueue(async () => { if (!target) events.unreachable?.('peer'); });
            }
        }, { signal: abort.signal });
        action.onReceive(ctx => !abort.signal.aborted && ctx.byteLength <= maxBytes);
        room.onPeerJoin(({ peerId }) => enqueue(async () => {
            check(!target, 'already connected');
            const peer = room.getPeers()[peerId];
            check(peer?.direct && peer.connection, 'direct channel required');
            clearTimeout(relayCheck);
            target = peerId;
            await events.connected(binding(peer.connection.localDescription), binding(peer.connection.remoteDescription));
        }));
        action.onMessage((data, { peerId, metadata }) => enqueue(async () => {
            check(target && peerId === target, 'unknown sender');
            if (metadata) {
                check(data instanceof Uint8Array, 'binary');
                await events.message(metadata, data);
            } else await events.message(data);
        }));
        room.onPeerLeave(({ peerId }) => { if (peerId === target) void close(); });
        return {
            async send(frame, bytes) {
                check(!abort.signal.aborted && target && room.getPeers()[target]?.direct, 'closed');
                const opts = { target, signal: abort.signal };
                if (bytes) await action.send(bytes, { ...opts, metadata: frame });
                else await action.send(frame, opts);
            },
            close
        };
    }
};
