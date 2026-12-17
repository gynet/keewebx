import { check, isDigest, nonce } from '@keewebx/crypto';
import {
    verifyRevision, verifyRevisionSnapshot, verifyStoredReceipt, type RevisionReceipt, type RevisionSnapshot, type VaultRevision
} from '@keewebx/sync/revision';
import type { QueuedRevision, RevisionQueueStore } from '@keewebx/sync/revision-queue';
import { revisionQueueRecords, storageReceipts, vaultStateKey, type StorageGrant } from '../records';
import type { VaultState } from '../store';
import { snapshotRecords } from './snapshots';
import { fileTransaction, listRecords, sameBytes, type Guard } from './transaction';

interface BrowserOutbox extends RevisionQueueStore {
    stage(grant: StorageGrant, author: string, input: RevisionSnapshot, guard: Guard): Promise<boolean>;
    stored(grant: StorageGrant, revision: VaultRevision): Promise<boolean>;
}

/** Bind this store to the same file, vault and session as browserSnapshots.
 * The key deduplicates uploads. The two additional IDs distinguish a new
 * grant or a new attempt after cancellation from a late acknowledgement.
 */
export function browserRevisionQueue(db: IDBDatabase, fileId: string, vaultId: string, current: Guard,
    membershipDigest?: string): BrowserOutbox {
    check(isDigest(vaultId), 'vault id');
    check(membershipDigest === undefined || isDigest(membershipDigest), 'membership digest');
    const records = revisionQueueRecords(fileId, vaultId);
    const receipts = storageReceipts(fileId, vaultId);
    const snapshots = snapshotRecords(fileId, vaultId);

    function target(id: string, peer: string) {
        check(id === vaultId && typeof peer === 'string' && /^04[0-9a-f]{128}$/.test(peer), 'queue target');
    }

    // Detach caller-owned objects before the first asynchronous request.
    function copy({ vaultId: id, peer, revisionId, grantId, entryId }: QueuedRevision): QueuedRevision {
        target(id, peer);
        check(isDigest(revisionId) && isDigest(grantId) && isDigest(entryId), 'queue entry');
        return Object.freeze({ vaultId, peer, revisionId, grantId, entryId });
    }

    function readRow(cursor: IDBCursorWithValue) {
        const row = copy(cursor.value);
        check(indexedDB.cmp(cursor.key, records.key(row.peer, row.revisionId)) === 0, 'wrong queue key');
        return row;
    }

    // Read the persisted authorization in the same transaction as the row.
    // A suspended tab can still believe a previous grant is active.
    function activeId(state: VaultState | undefined, key: string) {
        const grants = state?.storageGrants?.filter(p => p.key === key && p.scope === vaultId);
        if (grants?.length !== 1 || !isDigest(grants[0].grantId)) return;
        check(grants[0].membershipDigest === membershipDigest, 'stale membership');
        return grants[0].grantId;
    }

    async function stored({ scope, key, grantId }: StorageGrant, input: VaultRevision) {
        target(scope, key);
        current();
        check(isDigest(grantId), 'stale grant');
        const revision = await verifyRevision(vaultId, input);
        const proofKey = receipts.key(key, revision.revisionId);
        const readProof = () => fileTransaction<RevisionReceipt | undefined>(db, fileId, 'readonly', current,
            ({ store, read, finish }) => {
                const state = store.get(vaultStateKey(fileId));
                read(store.get(proofKey), proof => finish(activeId(state.result, key) === grantId &&
                    proof?.grantId === grantId ? proof : undefined));
            });
        const proof = await readProof();
        if (!proof) return false;
        await verifyStoredReceipt(key, revision, proof);
        // Signature verification yielded. A revoke or rotation can win in another tab.
        const latest = await readProof();
        return latest?.requestId === proof.requestId &&
            latest.revisionId === proof.revisionId && latest.signature === proof.signature;
    }

    async function insert(input: QueuedRevision, validate: Guard, snapshot?: RevisionSnapshot) {
        const entry = copy(input);
        const { peer, revisionId, grantId } = entry;
        const key = records.key(peer, revisionId);
        const guard = () => { current(); validate(); };

        // An existing row may carry a different valid signature for the same
        // revision. Return it without writing anything, authenticate outside
        // IndexedDB, then compare again in a new transaction. Never spin.
        function attempt(candidate?: RevisionSnapshot) {
            return fileTransaction<boolean | VaultRevision>(db, fileId, 'readwrite', guard, operation => {
                const { store, read, finish } = operation;
                const state = store.get(vaultStateKey(fileId));
                const existing = store.openCursor(key);
                const confirmed = store.get(receipts.key(peer, revisionId));
                read(confirmed, proof => {
                    check(activeId(state.result, peer) === grantId, 'stale grant');
                    const row = existing.result && readRow(existing.result);
                    const enqueue = () => {
                        if (row?.grantId === grantId || proof?.grantId === grantId) return finish(false);
                        if (row) store.put(entry, key);
                        else store.add(entry, key);
                        finish(true);
                    };
                    if (!candidate) return enqueue();
                    read(store.get(fileId), bytes => {
                        check(sameBytes(bytes, candidate.bytes), 'changed on disk');
                        snapshots.append(operation, candidate, original => {
                            if (original && !sameRevision(original, candidate.revision)) return finish(original);
                            enqueue();
                        });
                    });
                });
            });
        }

        let result = await attempt(snapshot);
        if (typeof result !== 'boolean') {
            const revision = await verifyRevision(vaultId, result);
            check(snapshot && revision.revisionId === revisionId, 'inconsistent revision');
            result = await attempt({ revision, bytes: snapshot.bytes });
            check(typeof result === 'boolean', 'inconsistent revision');
        }
        // A duplicate can be either queued or acknowledged. A damaged proof
        // must not silently suppress delivery of an otherwise valid snapshot.
        if (!result && snapshot) {
            await stored({ scope: vaultId, key: peer, grantId }, snapshot.revision);
            guard();
        }
        return result;
    }

    function match(input: QueuedRevision, removal?: { guard: Guard; receipt?: RevisionReceipt }) {
        const entry = copy(input);
        const { peer, revisionId, grantId } = entry;
        const key = records.key(peer, revisionId);
        const guard = () => { current(); removal?.guard(); };
        const mode = removal ? 'readwrite' : 'readonly';
        return fileTransaction<boolean>(db, fileId, mode, guard, ({ store, read, finish }) => {
            const state = store.get(vaultStateKey(fileId));
            read(store.openCursor(key), cursor => {
                const row = cursor && readRow(cursor);
                const matches = activeId(state.result, peer) === grantId &&
                    row?.entryId === entry.entryId && row.grantId === grantId;
                if (matches && removal) {
                    if (removal.receipt) {
                        const { requestId, signature } = removal.receipt;
                        check(removal.receipt.revisionId === revisionId && isDigest(requestId), 'unexpected receipt');
                        store.put({ grantId, requestId, revisionId, signature }, receipts.key(peer, revisionId));
                    }
                    store.delete(key);
                }
                finish(matches);
            });
        });
    }

    return {
        insert: (entry, guard) => insert(entry, guard),
        has: entry => match(entry),
        remove: (entry, guard) => match(entry, { guard }),
        acknowledge: (entry, receipt, guard) => match(entry, { guard, receipt }),
        async stage({ scope, key: peer, grantId }, author, input, guard) {
            target(scope, peer);
            current();
            guard();
            const snapshot = await verifyRevisionSnapshot(vaultId, input);
            const { deviceId, revisionId } = snapshot.revision;
            check(deviceId === author && author !== peer, 'revision author');
            return insert({ vaultId, peer, grantId, revisionId, entryId: nonce() }, guard, snapshot);
        },
        stored,
        async list(id, peer) {
            target(id, peer);
            return fileTransaction<QueuedRevision[]>(db, fileId, 'readonly', current, operation => {
                operation.read(operation.store.get(vaultStateKey(fileId)), state => {
                    const grantId = activeId(state, peer);
                    if (!grantId) return operation.finish([]);
                    listRecords(operation, records.range(peer), cursor => {
                        const row = readRow(cursor);
                        return row.grantId === grantId ? row : undefined;
                    });
                });
            });
        }
    };
}

function sameRevision(a: VaultRevision, b: VaultRevision) {
    return a.version === b.version && a.vaultId === b.vaultId && a.revisionId === b.revisionId &&
        a.deviceId === b.deviceId && a.contentHash === b.contentHash && a.timestamp === b.timestamp &&
        a.signature === b.signature && Array.isArray(a.parents) && a.parents.length === b.parents.length &&
        b.parents.every((parent, i) => parent === a.parents[i]);
}
