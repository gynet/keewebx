import { check, isDigest } from '@keewebx/crypto';
import {
    verifyRevision, verifyRevisionSnapshot, type RevisionSnapshot, type RevisionStore, type VaultRevision
} from '@keewebx/sync/revision';
import { fileRecords } from 'storage/file-records';
import { fileTransaction, listRecords, sameBytes, type Guard, type Operation } from './transaction';

export function snapshotRecords(fileId: string, vaultId: string) {
    check(isDigest(vaultId), 'vault id');
    const records = fileRecords(fileId, 'revisions', vaultId);
    const metadata = (revisionId: string) => records.key('metadata', revisionId);
    const payload = (contentHash: string) => records.key('payload', contentHash);

    function stored(cursor: IDBCursorWithValue): VaultRevision {
        const row: VaultRevision = cursor.value;
        check(row && isDigest(row.revisionId) && isDigest(row.contentHash) &&
            indexedDB.cmp(cursor.key, metadata(row.revisionId)) === 0, 'wrong revision');
        return row;
    }

    // Run only with detached, verified input. The caller can append an outbox
    // entry before the same transaction commits. Never replace existing bytes.
    function append({ store, read }: Pick<Operation<unknown>, 'store' | 'read'>, { revision, bytes }: RevisionSnapshot,
        next: (previous: VaultRevision | undefined) => void) {
        check(revision.vaultId === vaultId, 'wrong vault');
        const key = metadata(revision.revisionId);
        const blob = payload(revision.contentHash);
        const existing = store.openCursor(key);
        read(store.get(blob), saved => {
            const row = existing.result ? stored(existing.result) : undefined;
            if (saved === undefined) {
                check(!row, 'missing revision payload');
                store.add(bytes, blob);
            } else {
                check(sameBytes(saved, bytes), 'inconsistent revision payload');
            }
            if (!row) store.add(revision, key);
            next(row);
        });
    }
    return { records, metadata, payload, stored, append };
}

/** One local file and one authorized vault per instance. Callers must pin
 * the session, file identity and grant in current(), including after a lock.
 * Only identical ciphertext is deduplicated. Metadata is signed separately.
 */
export function browserSnapshots(db: IDBDatabase, fileId: string, vaultId: string, current: Guard,
    admit?: (operation: Pick<Operation<unknown>, 'store' | 'read'>, proceed: () => void) => void): RevisionStore {
    const { records, metadata, payload, stored, append } = snapshotRecords(fileId, vaultId);
    function transaction<T>(mode: 'readonly' | 'readwrite', guard: Guard, work: (operation: Operation<T>) => void) {
        return fileTransaction<T>(db, fileId, mode, guard, operation => {
            if (admit) admit(operation, () => work(operation));
            else work(operation);
        });
    }

    async function readSnapshot(id: string, revisionId: string) {
        check(id === vaultId && isDigest(revisionId), 'wrong revision');
        const snapshot = await transaction<RevisionSnapshot | undefined>('readonly', current,
            ({ store, read, finish }) => {
                read(store.openCursor(metadata(revisionId)), cursor => {
                    if (!cursor) return finish(undefined);
                    const revision = stored(cursor);
                    read(store.get(payload(revision.contentHash)), bytes => finish({ revision, bytes }));
                });
            });
        const verified = snapshot && await verifyRevisionSnapshot(vaultId, snapshot);
        current();
        return verified;
    }

    return {
        read: readSnapshot,
        async putIfAbsent(input, authorized) {
            const guard = () => { current(); authorized(); };
            guard();
            const snapshot = await verifyRevisionSnapshot(vaultId, input);
            const original = await transaction<VaultRevision | undefined>('readwrite', guard,
                operation => append(operation, snapshot, operation.finish));
            // A duplicate may have a different signature. Authenticate the row we kept.
            if (original) {
                guard();
                check(original.contentHash === snapshot.revision.contentHash, 'wrong revision payload');
                await verifyRevision(vaultId, original);
            }
            guard();
        },
        async list(id) {
            check(id === vaultId, 'wrong vault');
            const rows = await transaction<VaultRevision[]>('readonly', current,
                operation => listRecords(operation, records.range('metadata'), stored));
            const verified = [];
            for (const row of rows) {
                verified.push(await verifyRevision(vaultId, row));
                current();
            }
            return verified;
        }
    };
}
