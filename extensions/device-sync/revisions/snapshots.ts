import { check, isDigest } from '@keewebx/crypto';
import {
    verifyRevision, verifyRevisionSnapshot, type RevisionSnapshot, type RevisionStore, type VaultRevision
} from '@keewebx/sync/revision';
import { fileRecords } from 'storage/file-records';
import { fileTransaction, listRecords, type Guard } from './transaction';

function sameBytes(left: unknown, right: ArrayBuffer) {
    if (!(left instanceof ArrayBuffer) || left.byteLength !== right.byteLength) return false;
    const saved = new Uint8Array(left);
    const expected = new Uint8Array(right);
    for (let i = 0; i < saved.length; i++) {
        if (saved[i] !== expected[i]) return false;
    }
    return true;
}

/** One local file and one authorized vault per instance. Callers must pin
 * the session, file identity and grant in current(), including after a lock.
 * Only identical ciphertext is deduplicated. Metadata is signed separately.
 */
export function browserSnapshots(db: IDBDatabase, fileId: string, vaultId: string, current: Guard): RevisionStore {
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

    async function readSnapshot(id: string, revisionId: string) {
        check(id === vaultId && isDigest(revisionId), 'wrong revision');
        const snapshot = await fileTransaction<RevisionSnapshot | undefined>(db, fileId, 'readonly', current,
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
            const { revision, bytes } = await verifyRevisionSnapshot(vaultId, input);
            const key = metadata(revision.revisionId);
            const blob = payload(revision.contentHash);
            const original = await fileTransaction<VaultRevision | undefined>(db, fileId, 'readwrite', guard, ({ store, read, finish }) => {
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
                    finish(row);
                });
            });
            // A duplicate may have a different signature. Authenticate the row we kept.
            if (original) {
                guard();
                check(original.contentHash === revision.contentHash, 'wrong revision payload');
                await verifyRevision(vaultId, original);
            }
            guard();
        },
        async list(id) {
            check(id === vaultId, 'wrong vault');
            const rows = await fileTransaction<VaultRevision[]>(db, fileId, 'readonly', current,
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
