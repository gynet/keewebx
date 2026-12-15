import { joinRoom } from 'trystero';
import { check, isDigest } from 'comp/device-sync/identity';
import { maxBytes, PairTransport, validateNetwork } from 'comp/device-sync/transport';

function binding(description: RTCSessionDescription | null) {
    const fingerprint = description?.sdp.match(/^a=fingerprint:sha-256 ([a-f0-9:]+)\r?$/im)?.[1]
        .replace(/:/g, '').toLowerCase();
    check(isDigest(fingerprint), 'no direct channel binding');
    return fingerprint;
}

// Keep all vendor types, peer IDs, ICE configuration and SDP inside this adapter.
export const trystero: PairTransport = {
    open(route, events, mode) {
        validateNetwork(route);
        check(isDigest(route.secret) && isDigest(route.room), 'route');
        const room = joinRoom({
            appId: 'keewebx-pair-v1',
            password: route.secret,
            trickleIce: !mode,
            passive: mode === 'passive',
            relayConfig: { urls: route.relays },
            rtcConfig: { iceServers: route.stun.map(urls => ({ urls })) }
        }, route.room);
        const action = room.makeAction('sync');
        const abort = new AbortController();
        let target = '';
        let queue = Promise.resolve();
        async function close(error?: unknown) {
            if (abort.signal.aborted) return;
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
            if (code !== 'relay-failed' && code !== 'peer-connect-failed') return;
            enqueue(async () => {
                if (!target) events.unreachable?.(code === 'relay-failed' ? 'relay' : 'peer');
            });
        }, { signal: abort.signal });
        action.onReceive(ctx => !abort.signal.aborted && ctx.byteLength <= maxBytes);
        room.onPeerJoin(({ peerId }) => enqueue(async () => {
            check(!target, 'already connected');
            const peer = room.getPeers()[peerId];
            check(peer?.direct && peer.connection, 'direct channel required');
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
