import { check } from '@keewebx/crypto';
import { ChannelInterrupted } from '@keewebx/p2p/transport';
import { pinLink, type RevisionLink } from './revision-link';
import { RevisionSuperseded, type revisionQueue } from './revision-queue';
import { uploadRevisions } from './revision-transfer';
import { retryDelay } from './retry';

function waitForRetry(delay: number, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        function abort() {
            clearTimeout(timer);
            reject(Error('revision link aborted'));
        }
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', abort);
            resolve();
        }, delay);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
    });
}

/** One publisher per vault, destination and grant. Wake after staging or
 * reconnecting. Hosts abort on lock, offline or revocation and create a new
 * publisher for a new grant. Retry only interruptions, never authorization
 * or protocol errors.
 * Always read confirmations from the durable outbox, never from wake().
 */
export function revisionPublisher(link: RevisionLink, queue: ReturnType<typeof revisionQueue>,
    wait: (delay: number, signal: AbortSignal) => Promise<void> = waitForRetry,
    schedule: (attempt: () => Promise<void>) => Promise<void> = attempt => attempt()) {
    const pinned = pinLink(link);
    const { vaultId, peer, signal, grant, grantId } = pinned;
    let running: Promise<void> | undefined;
    let requested = false;

    function current() {
        check(!signal.aborted && grant(vaultId, peer.key) === grantId, 'access denied');
    }

    async function drain() {
        let failures = 0;
        try {
            while (requested) {
                current();
                requested = false;
                try {
                    // Reacquire the host's write slot on every attempt, then
                    // read the durable queue again. Backoff holds no such slot.
                    await schedule(async () => {
                        current();
                        await uploadRevisions(pinned, queue);
                    });
                    failures = 0;
                } catch (error) {
                    // A concurrent save cancelled this revision and requested
                    // another pass. Do not let it mask a protocol failure.
                    if (requested && error instanceof RevisionSuperseded) continue;
                    if (!(error instanceof ChannelInterrupted)) throw error;
                    current();
                    const delay = retryDelay(++failures);
                    if (delay === undefined) throw error;
                    await wait(delay, signal);
                    requested = true;
                }
            }
        } finally {
            running = undefined;
        }
    }

    return {
        wake() {
            // Concurrent saves trigger one more durable read after the current
            // batch. Repeated wakeups never bypass the backoff or open a second link.
            requested = true;
            return running ??= Promise.resolve().then(drain);
        }
    };
}
