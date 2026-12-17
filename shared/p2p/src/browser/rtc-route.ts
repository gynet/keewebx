export type Candidate = RTCIceCandidateType | 'unknown';
export interface RtcRoute {
    route: 'unknown' | 'direct' | 'relay';
    local: Candidate;
    remote: Candidate;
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

// A Trystero connection carries a single data transport. Never guess from
// candidate priority, nomination, byte counts or the first successful check.
function selectedRoute(stats: RTCStatsReport, live?: RtcRoute): RtcRoute | undefined {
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
    if (entry.state !== 'succeeded' && !(entry.state === 'in-progress' && live?.route === 'direct')) return unknown;
    const local = stats.get(entry.localCandidateId), remote = stats.get(entry.remoteCandidateId);
    return pair(local?.type === 'local-candidate' && local.candidateType,
        remote?.type === 'remote-candidate' && remote.candidateType);
}

function liveRoute(pc: RTCPeerConnection) {
    try {
        const selected = pc.sctp?.transport?.iceTransport?.getSelectedCandidatePair?.();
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
async function inspect(pc: RTCPeerConnection, signal: AbortSignal): Promise<RtcRoute> {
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
    const stats = report && selectedRoute(report, live);
    if (!stats || !live) return stats ?? live ?? unknown;
    if (stats.route === 'relay') return stats;
    if (live.route === 'relay') return live;
    // A peer-reflexive candidate can become host/server-reflexive as trickled
    // candidates arrive. Both APIs must confirm directness on both ends.
    return stats.route === 'direct' && live.route === 'direct' ? stats : unknown;
}

// Keep the policy separate from route observation. A relay requires explicit
// approval, which this adapter does not yet support.
function allowsVaultData(path: RtcRoute) {
    return path.route === 'direct';
}

export function observeRoute(pc: RTCPeerConnection, signal: AbortSignal, publish: (route: RtcRoute) => void,
    blocked: (reason: 'relay' | 'unverified') => void) {
    let generation = 0, requested = 0, applied = 0;
    let current = unknown;
    let sending = 0;
    let timer: ReturnType<typeof setTimeout>;

    function reject() {
        blocked(current.route === 'relay' ? 'relay' : 'unverified');
    }
    async function refresh() {
        const epoch = generation, id = ++requested;
        const result = await inspect(pc, signal).catch(() => unknown);
        if (signal.aborted || epoch !== generation) return;
        if (id > applied) {
            applied = id;
            current = result;
            publish(current);
            if (sending && !allowsVaultData(current)) reject();
        }
    }
    async function requireDirect<T>(use: () => T) {
        const epoch = generation;
        await refresh();
        if (signal.aborted || epoch !== generation || !connected(pc) || !allowsVaultData(current)) {
            if (!signal.aborted) reject();
            throw Error('direct route required');
        }
        // Start the operation in the same turn as the final policy check.
        return use();
    }
    // Fallback for browsers without selectedcandidatepairchange.
    function schedule() {
        clearTimeout(timer);
        if (!signal.aborted) timer = setTimeout(() => void refresh().then(schedule), sending ? 200 : 2000);
    }
    function changed() {
        generation++;
        current = unknown;
        publish(current);
        // Invalidate the vendor's abort signal synchronously during chunked sends.
        if (sending) reject();
        else void refresh();
    }
    const ice = pc.sctp?.transport?.iceTransport;
    ice?.addEventListener?.('selectedcandidatepairchange', changed, { signal });
    ice?.addEventListener?.('statechange', changed, { signal });
    pc.addEventListener?.('iceconnectionstatechange', changed, { signal });
    pc.addEventListener?.('connectionstatechange', changed, { signal });
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    void refresh().then(schedule);

    return {
        requireDirect,
        send(write: () => Promise<void>) {
            return requireDirect(async () => {
                sending++;
                schedule();
                try { await write(); } finally { sending--; schedule(); }
            });
        }
    };
}
