import { pendingDestinations } from './report';
import { watchReport } from './report-changes';

// Subscribe before the first read so a concurrent enqueue cannot fall into
// the gap between resuming a file and listening for its next save.
export function observeOutbox(db: IDBDatabase, fileId: string, vaultId: string, signal: AbortSignal,
    deliver: (peer: string) => Promise<void>) {
    if (signal.aborted) return;
    // Serialize reads, not the lifetime of every destination. Each busy
    // destination can owe at most one fresh read after its current pass.
    const active = new Map<string, boolean>();
    let requested: 'all' | Set<string> = new Set();
    let reading = false;

    async function run(peer: string) {
        active.set(peer, false);
        try {
            await deliver(peer);
        } catch {
            // The publisher owns retries. Leave its rows for the next wake.
        } finally {
            const again = active.get(peer);
            active.delete(peer);
            if (again && !signal.aborted) {
                if (requested !== 'all') requested.add(peer);
                if (!reading) void drain();
            }
        }
    }

    async function drain() {
        reading = true;
        try {
            while (!signal.aborted && (requested === 'all' || requested.size)) {
                const selection = requested;
                requested = new Set();
                // A delivery can finish while this read is pending. Its rows
                // may still be in the result, so only use a later read for it.
                const busy = new Set(active.keys());
                if (selection === 'all') {
                    for (const peer of busy) active.set(peer, true);
                }
                let destinations: string[];
                try {
                    destinations = await pendingDestinations(db, fileId, vaultId,
                        peer => !busy.has(peer) && (selection === 'all' || selection.has(peer)));
                } catch {
                    // Retry only if another wake arrived while the read was
                    // pending. Otherwise wait for the next enqueue or resume.
                    continue;
                }
                for (const peer of destinations) {
                    if (signal.aborted) return;
                    void run(peer);
                }
            }
        } finally {
            reading = false;
        }
    }
    function wake() {
        if (signal.aborted) return;
        requested = 'all';
        if (!reading) void drain();
    }
    const stop = watchReport(db, fileId, wake, 'enqueue');
    signal.addEventListener('abort', stop, { once: true });
    wake();
}
