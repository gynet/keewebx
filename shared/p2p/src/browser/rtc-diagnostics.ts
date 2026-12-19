import type { Candidate, RtcRoute } from './rtc-route';

type Failure = 'discovery' | 'ice' | 'relay' | 'unverified' | 'interrupted';

export interface RtcSnapshot {
    readonly webrtc: boolean;
    readonly discovery: 'idle' | 'connecting' | 'online' | 'offline';
    readonly route: 'idle' | 'mixed' | RtcRoute['route'];
    readonly relayAllowed: boolean;
    readonly hasUnverifiedPath: boolean;
    readonly local: Candidate;
    readonly remote: Candidate;
    readonly failure: Failure | null;
}

interface Channel {
    online(): boolean;
    pair?: RtcRoute & { relayAllowed: boolean };
}

// One adapter can own several rooms (including a passive retry listener).
// Summarize joined peers only. Never attribute one peer's path to another.
export function createRtcDiagnostics(available = () => typeof RTCPeerConnection === 'function') {
    const channels = new Set<Channel>();
    const listeners = new Set<(value: RtcSnapshot) => void>();
    let failure: Failure | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;
    let cached: RtcSnapshot | undefined;
    function read(): RtcSnapshot {
        const active = [...channels];
        const pairs = active.flatMap(channel => channel.pair ?? []);
        const relayed = pairs.filter(pair => pair.route === 'relay');
        const relayAllowed = relayed.length > 0 && relayed.every(pair => pair.relayAllowed);
        const mixed = relayAllowed && pairs.some(pair => pair.route === 'direct');
        const common = (side: 'local' | 'remote') =>
            pairs.length && pairs.every(p => p[side] === pairs[0][side]) ? pairs[0][side] : 'unknown';
        const next: RtcSnapshot = {
            webrtc: available(),
            discovery: !active.length ? 'idle' : active.every(c => c.online()) ? 'online' :
                failure === 'discovery' ? 'offline' : 'connecting',
            route: !pairs.length ? 'idle' : mixed ? 'mixed' : relayed.length ? 'relay' :
                pairs.every(p => p.route === 'direct') ? 'direct' : 'unknown',
            relayAllowed,
            hasUnverifiedPath: pairs.some(pair => pair.route === 'unknown'),
            local: common('local'), remote: common('remote'), failure
        };
        if (!cached || (Object.keys(next) as (keyof RtcSnapshot)[]).some(key => next[key] !== cached?.[key])) {
            cached = Object.freeze(next);
        }
        return cached;
    }
    let last = read();
    function update() {
        // Socket state can change without an adapter callback. Poll it only
        // while the diagnostics UI is visible and the adapter owns rooms.
        if (listeners.size && channels.size) timer ??= setInterval(update, 1000);
        else { clearInterval(timer); timer = undefined; }
        if (!listeners.size) return;
        const next = read();
        if (next === last) return;
        last = next;
        for (const listener of listeners) {
            try { listener(next); } catch { /* Diagnostics must never interrupt a transfer. */ }
        }
    }
    return {
        diagnostics: {
            snapshot: read,
            subscribe(listener: (value: RtcSnapshot) => void) {
                listeners.add(listener);
                update();
                return () => { listeners.delete(listener); update(); };
            }
        },
        open(online: () => boolean, signal: AbortSignal) {
            const channel: Channel = { online };
            if (!channels.size) failure = null;
            channels.add(channel);
            signal.addEventListener('abort', () => { channels.delete(channel); update(); }, { once: true });
            // Subscribers can revoke a grant. Finish installing the room's
            // cancellation hooks before publishing its first notification.
            queueMicrotask(update);
            return {
                failed(reason: Failure) {
                    if (signal.aborted) return;
                    failure = reason;
                    update();
                },
                observe(pair: RtcRoute, relayAllowed = false) {
                    if (signal.aborted) return;
                    if ((pair.route === 'direct' || relayAllowed) && channel.pair?.route !== pair.route) failure = null;
                    channel.pair = { ...pair, relayAllowed };
                    update();
                }
            };
        }
    };
}
