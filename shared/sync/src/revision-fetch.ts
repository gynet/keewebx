import { check, isDigest } from '@keewebx/crypto';
import {
    verifyRevision, verifyRevisionSnapshot, type RevisionSnapshot, type RevisionStore, type VaultRevision
} from './revision';

export interface RevisionFetchOptions {
    readonly vaultId: string;
    readonly store: RevisionStore;
    readonly signal: AbortSignal;
    /** Stable share generation digest. Use a fresh nonce on regrant, undefined on withdrawal. */
    grant(): string | undefined;
    /** Resolve the authenticated connection at request time. The caller owns
     * timeouts and request IDs. Refusal or disconnection may return undefined. */
    fetch(peer: string, revisionId: string, signal: AbortSignal): Promise<RevisionSnapshot | undefined>;
}

export type RevisionFetchResult = 'present' | 'stored' | 'unavailable';

// Each active revision can hold a full ciphertext while waiting for a write.
// Apply backpressure instead of building a queue of unbounded snapshots.
const maxPending = 4;
const maxAnnouncements = 64;
interface Candidate {
    peer: string;
    approved: Promise<VaultRevision | undefined>;
}

/** Create one coordinator per active share, with storage scoped to that share.
 * The host admits the author and chain, authenticates source keys and aborts
 * on lock, local removal or withdrawal. A source need not be the author.
 * Only verified local readback yields present/stored. Announce again after
 * unavailable when another source comes online. Storage and grant errors reject.
 * Excess announcements reject at four active revisions per share or 64
 * announcements per job. Retry on the next reconciliation.
 */
export function revisionFetcher({ vaultId, store, signal, grant, fetch }: RevisionFetchOptions) {
    const generation = grant();
    check(isDigest(vaultId) && isDigest(generation), 'invalid share');
    const pending = new Map<string, { sources: Candidate[]; result: Promise<RevisionFetchResult> }>();
    let writes = Promise.resolve();

    function current() {
        check(!signal.aborted && grant() === generation, 'access denied');
    }

    async function exact(expected: VaultRevision, snapshot: RevisionSnapshot) {
        const verified = await verifyRevisionSnapshot(vaultId, snapshot);
        check(verified.revision.revisionId === expected.revisionId &&
            verified.revision.contentHash === expected.contentHash, 'wrong revision');
        return verified;
    }

    async function present(expected: VaultRevision) {
        const local = await store.read(vaultId, expected.revisionId);
        current();
        if (local === undefined) return false;
        await exact(expected, local);
        current();
        return true;
    }

    function commit(snapshot: RevisionSnapshot) {
        const write = writes.then(async (): Promise<RevisionFetchResult> => {
            current();
            const { revision } = snapshot;
            if (await present(revision)) return 'present';
            current();
            await store.putIfAbsent(snapshot, current);
            current();
            check(await present(revision), 'missing revision');
            return 'stored';
        });
        // Propagate the failure to this job without poisoning later writes.
        writes = write.then(() => {}, () => {});
        return write;
    }

    async function run(id: string, sources: Candidate[]): Promise<RevisionFetchResult> {
        const attempted = new Set<string>();
        try {
            // Include announcements made while a request is in flight. Only a
            // valid announcement consumes this peer's one attempt.
            for (const { peer, approved } of sources) {
                if (attempted.has(peer)) continue;
                const expected = await approved;
                current();
                if (!expected) continue;
                attempted.add(peer);
                if (await present(expected)) return 'present';
                current();
                let snapshot: RevisionSnapshot;
                try {
                    const reply = await fetch(peer, id, signal);
                    if (!reply || signal.aborted) continue;
                    snapshot = await exact(expected, reply);
                } catch {
                    // Only request and peer data errors can trigger failover.
                    continue;
                }
                current();
                return await commit(snapshot);
            }
            current();
            return 'unavailable';
        } finally {
            // No yield between exhausting the sources and retiring the job.
            pending.delete(id);
        }
    }

    function start(id: string, sources: Candidate[]) {
        return new Promise<RevisionFetchResult>((resolve, reject) => {
            // A stalled adapter may ignore cancellation. Settle callers now.
            function abort() {
                pending.delete(id);
                reject(Error('revision fetch aborted'));
            }
            signal.addEventListener('abort', abort, { once: true });
            void run(id, sources).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
        });
    }

    return {
        /** Announce a signed revision from an authenticated device public key.
         * All valid callers for the same revision share the job's outcome. */
        async announce(revision: VaultRevision, peer: string): Promise<RevisionFetchResult> {
            current();
            const { revisionId: id, contentHash } = revision;
            check(revision.vaultId === vaultId && isDigest(id) && isDigest(contentHash) && typeof peer === 'string' &&
                /^04[0-9a-f]{128}$/.test(peer), 'fetch target');
            const job = pending.get(id);
            check(job || pending.size < maxPending, 'fetch capacity');
            const sources = job?.sources ?? [];
            check(sources.length < maxAnnouncements, 'source capacity');

            // Reserve the source before awaiting verification. A bad announcement
            // rejects its caller without discarding other peers for the same ID.
            const verified = verifyRevision(vaultId, revision).then(signed => {
                check(signed.revisionId === id && signed.contentHash === contentHash, 'wrong revision');
                return signed;
            });
            sources.push({ peer, approved: verified.catch(() => undefined) });
            const result = job?.result ?? start(id, sources);
            if (!job) pending.set(id, { sources, result });
            const [, outcome] = await Promise.all([verified, result]);
            current();
            return outcome;
        }
    };
}
