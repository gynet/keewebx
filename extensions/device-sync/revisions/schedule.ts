// Without Web Locks we can serialize within this page only. Keep the slot
// until the active pass settles, even if a waiting caller cancels early.
const localTails = new Map<string, Promise<void>>();

function requestInPage<T>(name: string, signal: AbortSignal, run: () => Promise<T>) {
    return new Promise<T>((resolve, reject) => {
        const cancel = () => reject(signal.reason ?? new DOMException('Cancelled', 'AbortError'));
        if (signal.aborted) return cancel();
        signal.addEventListener('abort', cancel, { once: true });
        const previous = localTails.get(name) ?? Promise.resolve();
        const work = previous.then(() => {
            signal.removeEventListener('abort', cancel);
            if (signal.aborted) throw signal.reason ?? new DOMException('Cancelled', 'AbortError');
            return run();
        });
        // A failed pass rejects its caller, not the next request in line.
        const tail = work.then(resolve, reject).finally(() => {
            if (localTails.get(name) === tail) localTails.delete(name);
        });
        localTails.set(name, tail);
    });
}

async function requestSlot<T>(name: string, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    const locks = navigator.locks;
    if (locks) return await locks.request(name, { signal }, run);
    return requestInPage(name, signal, run);
}

// Acquire the slot before reading IndexedDB. A tab resuming after another
// tab commits must build a fresh work list, never replay its earlier list.
export function withVaultLock<T>(database: string, file: string, vault: string,
    signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    const name = JSON.stringify(['keewebx-revision-queue', database, file, vault]);
    return requestSlot(name, signal, run);
}

type Pass = () => Promise<void>;
type Schedule = (pass: Pass) => Promise<void>;

function coalesce(signal: AbortSignal, schedule: Schedule, create: (beginRead: () => void) => Pass) {
    let waiting: Promise<void> | undefined;
    let started = false;
    const drain = create(() => {
        // A save before the first durable read is covered by this pass.
        // Later retries must not clear the next request waiting behind it.
        if (started) return;
        started = true;
        waiting = undefined;
    });
    async function run() {
        if (signal.aborted) throw signal.reason ?? new DOMException('Cancelled', 'AbortError');
        started = false;
        await drain();
    }
    return function wake(): Promise<void> {
        if (waiting) return waiting;
        const pass = schedule(run);
        const request = pass.finally(() => {
            // A cancelled request never enters the callback.
            if (waiting === request) waiting = undefined;
        });
        waiting = request;
        return request;
    };
}

export function scheduleVaultQueue(database: string, file: string, vault: string, signal: AbortSignal, drain: Pass) {
    const acquire: Schedule = run => withVaultLock(database, file, vault, signal, run);
    return coalesce(signal, acquire, beginRead => async () => {
        beginRead();
        await drain();
    });
}

// Always take the destination slot first. It spans retry delays so another
// tab cannot bypass the wait. Hold the vault only during each actual pass,
// leaving it available for other destinations and local history repairs.
export function scheduleDestinationQueue(database: string, file: string, vault: string, peer: string,
    signal: AbortSignal, create: (attempt: Schedule) => Pass) {
    const name = JSON.stringify(['keewebx-revision-destination', database, file, vault, peer]);
    const acquire: Schedule = run => requestSlot(name, signal, run);
    return coalesce(signal, acquire, beginRead => {
        function attempt(run: Pass) {
            return withVaultLock(database, file, vault, signal, async () => {
                beginRead();
                await run();
            });
        }
        return create(attempt);
    });
}
