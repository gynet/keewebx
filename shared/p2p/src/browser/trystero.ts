import { getRelaySockets, joinRoom } from 'trystero';
import { check, isDigest } from '@keewebx/crypto';
import { ChannelInterrupted, maxBytes, type PairTransport, validateNetwork } from '../transport';
import { createRtcDiagnostics } from './rtc-diagnostics';
import { createRoomIce } from './rtc-config';
import { observeRoute } from './rtc-route';

export function rtcTransport(implementation?: typeof RTCPeerConnection, onRelay?: () => void, onDirect?: () => void) {
    const monitor = createRtcDiagnostics(() => typeof (implementation ?? globalThis.RTCPeerConnection) === 'function');
    const transport: PairTransport = { open: roomOpener(monitor, implementation, onRelay, onDirect) };
    return { transport, diagnostics: monitor.diagnostics };
}

export const { transport: trystero, diagnostics: rtcDiagnostics } = rtcTransport();

// Keep each capability a separate one-byte inline action. Trystero drops
// unregistered inline actions, so older peers still receive the same hello.
const capabilityVersion = '1';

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

// Keep all vendor types, peer IDs, ICE configuration and SDP inside this adapter.
function roomOpener(monitor: ReturnType<typeof createRtcDiagnostics>,
    implementation?: typeof RTCPeerConnection, onRelay?: () => void, onDirect?: () => void): PairTransport['open'] {
    return function open(route, events, mode) {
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
        })), implementation);
        const { turn, rtcPolyfill, rtcConfig } = ice;
        const requireLocalRelay = turn?.kind === 'keewebx';
        // Only these two policies select one unambiguous path for all guarded sends.
        let reportPath = requireLocalRelay ? onRelay : !turn ? onDirect : undefined;
        const join = () => joinRoom({
            appId: 'keewebx-pair-v1',
            password: route.secret,
            // Keep the relay candidate with its offer or answer. Sending it
            // separately can leave one browser waiting for the only usable route.
            trickleIce: !mode && !turn,
            passive: mode === 'passive',
            rtcPolyfill,
            // The native CLI reports discovery failures through its diagnostics.
            // Do not print vendor warnings containing raw relay messages there.
            relayConfig: { urls: route.relays, warnOnRelayFailure: !implementation },
            rtcConfig
        }, route.room);
        let room: ReturnType<typeof join>;
        try {
            room = join();
        } catch (error) {
            abort.abort();
            ice.stop();
            throw error;
        }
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
                    ice.stop();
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
                // Measure from the first failure. Repeated socket errors must
                // not postpone the diagnosis until the full pairing timeout.
                if (negotiating || relayCheck !== undefined) return;
                relayCheck = setTimeout(() => enqueue(async () => {
                    relayCheck = undefined;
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
        function capability(type: string) {
            const feature = room.makeAction<string>(type);
            let supported = false;
            feature.onReceive(ctx => !abort.signal.aborted && !supported && ctx.byteLength === capabilityVersion.length &&
                ctx.metadata === undefined && (!target || ctx.peerId === target));
            feature.onMessage((version, { peerId, metadata }) => enqueue(async () => {
                if (version !== capabilityVersion || metadata !== undefined || supported || !target || peerId !== target) return;
                await path.requireRoute(() => { supported = currentPeer(); });
            }));
            return {
                get supported() { return supported && currentPeer(); },
                announce: () => path.send(() => {
                    check(currentPeer(), 'closed');
                    return feature.send(capabilityVersion, { target, signal: abort.signal });
                })
            };
        }
        const live = events.liveCatalog === true ? capability('kwxLive') : undefined;
        const names = events.deviceNames === true ? capability('kwxName') : undefined;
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
                // Trystero 0.27 ignores data-only renegotiation on an open
                // channel. Drop the binding so bounded retries authenticate
                // a fresh session under the current grants.
                const error = reason === 'interrupted' ? new ChannelInterrupted('ICE interrupted') :
                    Error(turn ? 'verified route required' : 'direct route required');
                void close(error, true);
            }, { turnUrl: turn?.url, requireLocalRelay, isCurrent: configurationCurrent });
            if (abort.signal.aborted) return;
            local = binding(connection.localDescription);
            remote = binding(connection.remoteDescription);
            if (live || names) {
                if (live) await live.announce();
                if (names) await names.announce();
                check(currentPeer(), 'closed');
            }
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
            get liveCatalog() { return live?.supported === true; },
            get deviceNames() { return names?.supported === true; },
            // Keep the request off the ordered receive queue. A delayed pong
            // must not hold up catalog messages, acknowledgements or teardown.
            async ping() {
                check(currentPeer(), 'closed');
                const elapsed = await path.requireRoute(() => {
                    check(currentPeer(), 'closed');
                    return room.ping(target);
                });
                // A reply may arrive after a switch of the selected pair.
                return path.requireRoute(() => {
                    check(currentPeer(), 'closed');
                    return elapsed;
                });
            },
            async send(frame, bytes, beforeDispatch) {
                check(currentPeer(), 'closed');
                const opts = { target, signal: abort.signal };
                if (!beforeDispatch && !turn && !bytes && pairingFrame(frame)) return action.send(frame, opts);
                await path.send(() => {
                    check(currentPeer(), 'closed');
                    return bytes ? action.send(bytes, { ...opts, metadata: frame }) : action.send(frame, opts);
                }, beforeDispatch);
                // A grant, an offer or a remote relay candidate alone does not
                // establish use of the hosted relay by this channel.
                if (reportPath && !abort.signal.aborted) {
                    const report = reportPath;
                    reportPath = undefined;
                    try { report(); } catch { /* Reporting must never turn a completed send into a retry. */ }
                }
            },
            close
        };
    };
}
