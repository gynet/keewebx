import { normalizeTurnUrl } from '../turn';

export type Candidate = RTCIceCandidateType | 'unknown';
export interface RtcRoute {
    route: 'unknown' | 'direct' | 'relay';
    local: Candidate;
    remote: Candidate;
}

interface RoutePolicy {
    readonly turnUrl?: string;
    readonly requireLocalRelay?: boolean;
    isCurrent(): boolean;
}

function candidate(value: unknown): Candidate {
    return value === 'host' || value === 'srflx' || value === 'prflx' || value === 'relay' ? value : 'unknown';
}

function pair(localType?: unknown, remoteType?: unknown): RtcRoute {
    const local = candidate(localType), remote = candidate(remoteType);
    const route = local === 'relay' || remote === 'relay' ? 'relay' :
        local === 'unknown' || remote === 'unknown' ? 'unknown' : 'direct';
    return { route, local, remote };
}

const unknown = pair();
const initialSelectionMs = 250;

// A Trystero connection carries a single data transport. Never guess from
// candidate priority, nomination, byte counts or the first successful check.
function selectedRoute(stats: RTCStatsReport, turnUrl?: string, live?: RtcRoute): RtcRoute | undefined {
    const selected = new Set<string>();
    stats.forEach(stat => {
        if (stat.type === 'transport' && stat.selectedCandidatePairId) selected.add(stat.selectedCandidatePairId);
        // Firefox supplies this on the candidate pair instead of a transport ID.
        if (stat.type === 'candidate-pair' && stat.selected === true) selected.add(stat.id);
    });
    if (!selected.size) return;
    if (selected.size !== 1) return unknown;
    const [id] = selected;
    const entry = stats.get(id);
    if (entry?.type !== 'candidate-pair' || entry.selected === false) return unknown;
    // Chromium can report an in-progress connectivity check on a working,
    // selected pair. Require independent confirmation from the live transport.
    if (entry.state !== 'succeeded' && !(entry.state === 'in-progress' && live && live.route !== 'unknown')) return unknown;
    const local = stats.get(entry.localCandidateId), remote = stats.get(entry.remoteCandidateId);
    // Only the local candidate can identify the server this browser used.
    // Firefox can omit its URL. A reported URL must agree with the grant,
    // even when the live transport independently confirms a relay.
    if (turnUrl && local?.type === 'local-candidate' && local.candidateType === 'relay' && local.url) {
        try {
            if (normalizeTurnUrl(local.url) !== turnUrl) return unknown;
        } catch { return unknown; }
    }
    return pair(local?.type === 'local-candidate' && local.candidateType,
        remote?.type === 'remote-candidate' && remote.candidateType);
}

function liveRoute(pc: RTCPeerConnection) {
    try {
        const selected = pc.sctp?.transport?.iceTransport?.getSelectedCandidatePair?.();
        // Missing API means stats are our only source. An explicit null
        // contradicts any previously selected pair still visible in stats.
        if (selected === null) return null;
        if (selected) return pair(selected.local?.type, selected.remote?.type);
    } catch { /* Some engines expose only stats. */ }
}

function connected(pc: RTCPeerConnection) {
    const ice = pc.sctp?.transport?.iceTransport?.state;
    return (!pc.connectionState || pc.connectionState === 'connected') &&
        (!ice || ice === 'connected' || ice === 'completed') &&
        (!pc.iceConnectionState || pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed');
}

// Bound a stalled stats request, including during teardown. Only the two
// candidate types may leave this function, never stats, SDP or browser errors.
async function inspect(pc: RTCPeerConnection, signal: AbortSignal, turnUrl?: string): Promise<RtcRoute> {
    if (!connected(pc) || signal.aborted) return unknown;
    let cancel!: () => void;
    const timeout = new Promise<undefined>(resolve => { cancel = () => resolve(undefined); });
    const timer = setTimeout(cancel, 1500);
    signal.addEventListener('abort', cancel, { once: true });
    let report: RTCStatsReport | undefined;
    try {
        report = await Promise.race([pc.getStats(), timeout]);
    } catch { /* The data channel's ICE transport can also identify its selected pair. */ }
    finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
    }
    if (!connected(pc) || signal.aborted) return unknown;
    const live = liveRoute(pc);
    if (live === null) return unknown;
    const stats = report && selectedRoute(report, turnUrl, live);
    if (!stats || !live) return stats ?? live ?? unknown;
    if (stats.route === 'relay' || live.route === 'relay') {
        // Preserve evidence of a relay, but never authorize a partial pair or
        // combine reports from opposite sides of an ICE switch.
        const agree = (a: Candidate, b: Candidate) =>
            a === 'unknown' || b === 'unknown' || (a === 'relay') !== (b === 'relay') ? 'unknown' : a;
        return { route: 'relay', local: agree(stats.local, live.local), remote: agree(stats.remote, live.remote) };
    }
    // A peer-reflexive candidate can become host/server-reflexive as trickled
    // candidates arrive. Both APIs must confirm directness on both ends.
    return stats.route === 'direct' && live.route === 'direct' ? stats : unknown;
}

export function observeRoute(pc: RTCPeerConnection, signal: AbortSignal,
    publish: (route: RtcRoute, relayAllowed: boolean) => void, blocked: (reason: 'relay' | 'unverified' | 'interrupted') => void,
    policy: RoutePolicy) {
    let generation = 0, requested = 0, applied = 0;
    let current = unknown;
    let sending = 0;
    let timer: ReturnType<typeof setTimeout>;

    function relayAllowed() {
        return !!policy.turnUrl && current.route === 'relay' && current.local !== 'unknown' && current.remote !== 'unknown' &&
            (!policy.requireLocalRelay || current.local === 'relay');
    }
    function allowed() {
        return current.route === 'direct' ? !policy.requireLocalRelay : relayAllowed();
    }
    function reject() {
        blocked(current.route === 'relay' && !policy.turnUrl ? 'relay' : 'unverified');
    }
    // The peer and its ICE transport can report loss in either order.
    // Handle it before a route change can abort a send as merely unverified.
    function checkTransport() {
        if (signal.aborted) return false;
        const states = [pc.connectionState, pc.iceConnectionState, pc.sctp?.transport?.iceTransport?.state];
        if (states.some(state => state === 'disconnected' || state === 'failed' || state === 'closed')) {
            blocked('interrupted');
            return false;
        }
        return true;
    }
    async function refresh() {
        if (!checkTransport() || !policy.isCurrent()) return;
        const epoch = generation, id = ++requested;
        const result = await inspect(pc, signal, policy.turnUrl).catch(() => unknown);
        if (epoch !== generation || !checkTransport() || !policy.isCurrent()) return;
        if (id > applied) {
            applied = id;
            current = result;
            publish(current, relayAllowed());
            if (sending && !allowed()) reject();
        }
    }
    async function requireRoute<T>(use: () => T, beforeDispatch?: () => Promise<void>) {
        // Trickle ICE may replace a working pair while stats or the storage
        // grant are being read. Discard both checks and sample the new pair.
        // Bound churn, and never retry a write that has reached the vendor.
        for (let attempt = 0; attempt < 3; attempt++) {
            const epoch = generation;
            await refresh();
            if (signal.aborted || !connected(pc) || !policy.isCurrent()) break;
            if (epoch !== generation) continue;
            if (!allowed()) break;
            if (beforeDispatch) {
                await beforeDispatch();
                if (signal.aborted || !connected(pc) || !policy.isCurrent()) break;
                if (epoch !== generation) continue;
                if (!allowed()) break;
            }
            // Start the operation in the same turn as the final policy check.
            return use();
        }
        if (!signal.aborted) reject();
        throw Error(policy.turnUrl ? 'verified route required' : 'direct route required');
    }
    // Fallback for browsers without selectedcandidatepairchange.
    function schedule() {
        clearTimeout(timer);
        if (!signal.aborted) timer = setTimeout(() => void refresh().then(schedule), sending ? 200 : 2000);
    }
    function changed() {
        if (!checkTransport()) return;
        generation++;
        current = unknown;
        publish(current, false);
        // Invalidate the vendor's abort signal synchronously during chunked sends.
        if (sending) reject();
        else void refresh();
    }
    const ice = pc.sctp?.transport?.iceTransport;
    // Chromium can open SCTP on a provisional pair, then replace it during
    // a protected write. Give initial ICE selection one bounded window,
    // shared with the handshake. Waiting never authorizes a route.
    const initialDeadline = performance.now() + initialSelectionMs;
    function initialSelection() {
        const remaining = initialDeadline - performance.now();
        if (signal.aborted || ice?.state !== 'connected' || generation !== 0 || remaining <= 0) return;
        return new Promise<void>(resolve => {
            const resume = () => {
                clearTimeout(timeout);
                signal.removeEventListener('abort', resume);
                ice.removeEventListener('selectedcandidatepairchange', resume);
                ice.removeEventListener('statechange', resume);
                resolve();
            };
            const timeout = setTimeout(resume, remaining);
            signal.addEventListener('abort', resume, { once: true });
            ice.addEventListener('selectedcandidatepairchange', resume);
            ice.addEventListener('statechange', resume);
        });
    }
    ice?.addEventListener?.('selectedcandidatepairchange', changed, { signal });
    ice?.addEventListener?.('statechange', changed, { signal });
    pc.addEventListener?.('iceconnectionstatechange', changed, { signal });
    pc.addEventListener?.('connectionstatechange', changed, { signal });
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    void refresh().then(schedule);

    return {
        requireRoute,
        async send(write: () => Promise<void>, beforeDispatch?: () => Promise<void>) {
            const settling = initialSelection();
            if (settling) await settling;
            return requireRoute(async () => {
                sending++;
                schedule();
                try { await write(); } finally { sending--; schedule(); }
            }, beforeDispatch);
        }
    };
}
