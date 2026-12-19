export type HeartbeatEvent = 'sent' | 'ack' | 'failed' | 'timeout' | 'sleep_gap';

const intervalMs = 15_000;
const timeoutMs = 12_000;

// A successful probe must come back over the already established data channel.
// The transport's own promise may never settle after a network change.
export function heartbeat(ping: () => Promise<number>, lost: () => void,
    report?: (event: HeartbeatEvent, latency?: number) => void) {
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false, pending = false;
    let due = Date.now() + intervalMs;
    let generation = 0;

    function stop() {
        stopped = true;
        clearTimeout(timer);
    }
    function fail(event: 'timeout' | 'failed') {
        stop();
        report?.(event);
        lost();
    }
    function probe() {
        if (stopped) return;
        const delayed = Date.now() - due > timeoutMs;
        if (pending && !delayed) return;
        pending = true;
        const attempt = ++generation;
        clearTimeout(timer);
        due = Date.now() + timeoutMs;
        // On wake, a queued reply or rejection can run before the timeout.
        // All three must apply the same deadline to the same probe.
        function finish(ms?: number, timedOut = false) {
            if (stopped || !pending || generation !== attempt) return;
            const overdue = Date.now() - due;
            if (overdue > timeoutMs) return probe();
            if (timedOut || overdue >= 0) return fail('timeout');
            if (ms === undefined || !Number.isFinite(ms) || ms < 0) return fail('failed');
            clearTimeout(timer);
            pending = false;
            due = Date.now() + intervalMs;
            timer = setTimeout(probe, intervalMs);
            report?.('ack', ms);
        }
        timer = setTimeout(() => finish(undefined, true), timeoutMs);
        if (delayed) report?.('sleep_gap');
        report?.('sent');
        void Promise.resolve().then(() => {
            if (!stopped && generation === attempt) return ping();
        }).then(ms => finish(ms), () => finish());
    }
    timer = setTimeout(probe, intervalMs);
    return { stop, probe };
}
