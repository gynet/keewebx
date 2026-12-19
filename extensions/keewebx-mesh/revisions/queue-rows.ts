import { check, isDigest } from '@keewebx/crypto';
import type { QueuedRevision } from '@keewebx/sync/revision-queue';
import { revisionQueueRecords } from '../records';

export function queueRows(fileId: string, vaultId: string) {
    const records = revisionQueueRecords(fileId, vaultId);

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

    return { records, target, copy, readRow };
}
