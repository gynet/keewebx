import { check, isDigest } from '@keewebx/crypto';
import type { QueuedRevision, RevisionQueueStore } from '@keewebx/sync/revision-queue';
import { fileRecords } from 'storage/file-records';
import { fileTransaction, listRecords, type Guard } from './transaction';

type Action = { kind: 'has' } | { kind: 'insert' | 'remove'; guard: Guard };

/** Bind this store to the same file, vault and session as browserSnapshots.
 * The key deduplicates uploads. The two additional IDs distinguish a new
 * grant or a new attempt after cancellation from a late acknowledgement.
 */
export function browserRevisionQueue(db: IDBDatabase, fileId: string, vaultId: string, current: Guard): RevisionQueueStore {
    check(isDigest(vaultId), 'vault id');
    const records = fileRecords(fileId, 'revisions', vaultId, 'queue');

    function target(id: string, peer: string) {
        check(id === vaultId && typeof peer === 'string' && /^04[0-9a-f]{128}$/.test(peer), 'queue target');
    }

    // Detach caller-owned objects before the first asynchronous request.
    function copy({ vaultId: id, peer, revisionId, grantId, entryId }: QueuedRevision): QueuedRevision {
        target(id, peer);
        check(isDigest(revisionId) && isDigest(grantId) && isDigest(entryId), 'queue entry');
        return Object.freeze({ vaultId, peer, revisionId, grantId, entryId });
    }

    function stored(cursor: IDBCursorWithValue) {
        const row = copy(cursor.value);
        check(indexedDB.cmp(cursor.key, records.key(row.peer, row.revisionId)) === 0, 'wrong queue key');
        return row;
    }

    async function apply(input: QueuedRevision, action: Action) {
        const entry = copy(input);
        const key = records.key(entry.peer, entry.revisionId);
        const guard = () => {
            current();
            if (action.kind !== 'has') action.guard();
        };
        const mode = action.kind === 'has' ? 'readonly' : 'readwrite';
        return fileTransaction<boolean>(db, fileId, mode, guard, ({ store, read, finish }) => {
            read(store.openCursor(key), cursor => {
                const row = cursor && stored(cursor);
                if (action.kind === 'insert') {
                    if (!row) store.add(entry, key);
                    return finish(!row);
                }
                const matches = row?.entryId === entry.entryId && row.grantId === entry.grantId;
                if (matches && action.kind === 'remove') store.delete(key);
                finish(matches);
            });
        });
    }

    return {
        insert: (entry, guard) => apply(entry, { kind: 'insert', guard }),
        has: entry => apply(entry, { kind: 'has' }),
        remove: (entry, guard) => apply(entry, { kind: 'remove', guard }),
        async list(id, peer) {
            target(id, peer);
            return listRecords(db, fileId, current, records.range(peer), stored);
        }
    };
}
