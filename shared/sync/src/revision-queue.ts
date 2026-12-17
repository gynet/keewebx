import { check, isDigest, nonce } from '@keewebx/crypto';
import {
    expectRevisionReceipt, verifyRevisionSnapshot, type RevisionReceipt, type RevisionSnapshot, type RevisionStore
} from './revision';

export interface RevisionQueueKey {
    readonly vaultId: string;
    readonly peer: string;
    readonly revisionId: string;
}

export interface QueuedRevision extends RevisionQueueKey {
    readonly grantId: string;
    readonly entryId: string;
}

/** Persist just these five IDs. Insert once per (vaultId, peer, revisionId).
 * Every conditional operation must match all five IDs. Mutations call guard immediately
 * before atomic commit and resolve true only for a durable change.
 */
export interface RevisionQueueStore {
    insert(entry: QueuedRevision, guard: () => void): Promise<boolean>;
    list(vaultId: string, peer: string): Promise<readonly QueuedRevision[]>;
    has(entry: QueuedRevision): Promise<boolean>;
    /** Cancel without manufacturing evidence of delivery. */
    remove(entry: QueuedRevision, guard: () => void): Promise<boolean>;
    /** Atomically commit verified proof and conditional deletion. */
    acknowledge(entry: QueuedRevision, receipt: RevisionReceipt, guard: () => void): Promise<boolean>;
}

export interface RevisionUpload {
    /** Authenticated remote public key, unavailable when the session ends. */
    readonly peer: string | undefined;
    /** Recheck durable authorization after signing and before payload dispatch. */
    publish(requestId: string, snapshot: RevisionSnapshot, guard: () => void,
        beforePayload: () => Promise<void>): Promise<RevisionReceipt>;
}

function checkTarget(vaultId: string, peer: string) {
    check(isDigest(vaultId) && typeof peer === 'string' && /^04[0-9a-f]{128}$/.test(peer), 'queue target');
}

function detach({ vaultId, peer, revisionId, grantId, entryId }: QueuedRevision): QueuedRevision {
    checkTarget(vaultId, peer);
    check(isDigest(revisionId) && isDigest(grantId) && isDigest(entryId), 'queue entry');
    return Object.freeze({ vaultId, peer, revisionId, grantId, entryId });
}

// A stalled upload owns only its grant's slot. All entry IDs for that grant
// compete for the same slot, but only the exact queued entry can cancel it.
function sendKey({ vaultId, peer, revisionId, grantId }: QueuedRevision) {
    return JSON.stringify([vaultId, peer, revisionId, grantId]);
}
const sending = new Map<string, { entryId: string; cancelled: boolean; session: RevisionUpload }>();

export class RevisionSuperseded extends Error {
    constructor() { super('inactive upload'); }
}

/** The host supplies the current send grant ID, stable across restarts, unique per
 * grant (a fresh nonce) and absent while access is denied. Cancel before requeueing
 * under a new grant. The host schedules retries and owns transport timeouts.
 */
export function revisionQueue(store: RevisionQueueStore, snapshots: Pick<RevisionStore, 'read'>, author: string,
    grant: (vaultId: string, peer: string) => string | undefined) {
    function authorize({ vaultId, peer, grantId }: QueuedRevision) {
        check(grant(vaultId, peer) === grantId, 'access denied');
    }

    return {
        async enqueue({ vaultId, peer, revisionId }: RevisionQueueKey) {
            checkTarget(vaultId, peer);
            const grantId = grant(vaultId, peer);
            check(grantId, 'access denied');
            const entry = detach({ vaultId, peer, revisionId, grantId, entryId: nonce() });
            return await store.insert(entry, () => authorize(entry)) ? entry : undefined;
        },

        async pending(vaultId: string, peer: string) {
            checkTarget(vaultId, peer);
            return (await store.list(vaultId, peer)).map(row => {
                const entry = detach(row);
                check(entry.vaultId === vaultId && entry.peer === peer, 'wrong queue target');
                return entry;
            });
        },

        async cancel(row: QueuedRevision) {
            const entry = detach(row);
            const attempt = sending.get(sendKey(entry));
            if (attempt?.entryId === entry.entryId) attempt.cancelled = true;
            return store.remove(entry, () => {});
        },

        /** True only when this attempt verified a fresh receipt and removed its own entry. */
        async retry(row: QueuedRevision, session: RevisionUpload): Promise<boolean> {
            const entry = detach(row);
            const { vaultId, peer, revisionId } = entry;
            const key = sendKey(entry);
            // A disconnect can leave a stale IndexedDB operation awaiting
            // completion. Its old session no longer owns the send slot.
            const busy = sending.get(key);
            if (busy && !busy.cancelled && busy.session.peer === peer) return false;
            const attempt = { entryId: entry.entryId, cancelled: false, session };
            sending.set(key, attempt);
            const guard = () => {
                authorize(entry);
                check(session.peer === peer, 'wrong peer');
                if (attempt.cancelled || sending.get(key) !== attempt) throw new RevisionSuperseded();
            };
            try {
                guard();
                if (!await store.has(entry)) return false;
                guard();
                const source = await snapshots.read(vaultId, revisionId);
                check(source, 'missing revision');
                const snapshot = await verifyRevisionSnapshot(vaultId, source);
                const { revision } = snapshot;
                check(revision.revisionId === revisionId && revision.deviceId === author, 'wrong revision');
                if (!await store.has(entry)) return false;
                const receipt = expectRevisionReceipt(peer, revision);
                guard();
                // A different tab can revoke access during negotiation, signing
                // or route selection. Recheck the durable row before dispatch.
                const beforePayload = async () => {
                    guard();
                    if (!await store.has(entry)) throw new RevisionSuperseded();
                    guard();
                };
                const { requestId, revisionId: storedId, signature } =
                    await session.publish(receipt.requestId, snapshot, guard, beforePayload);
                if (attempt.cancelled) return false;
                const response = Object.freeze({ requestId, revisionId: storedId, signature });
                check(await receipt.accept(response), 'duplicate receipt');
                guard();
                return await store.acknowledge(entry, response, guard);
            } finally {
                if (sending.get(key) === attempt) sending.delete(key);
            }
        }
    };
}
