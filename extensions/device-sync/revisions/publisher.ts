import { check, isDigest } from '@keewebx/crypto';
import type { RevisionSnapshot, VaultRevision } from '@keewebx/sync/revision';
import { revisionPublisher } from '@keewebx/sync/revision-publisher';
import { revisionQueue } from '@keewebx/sync/revision-queue';
import type { RevisionLink } from '@keewebx/sync/revision-transfer';
import { browserRevisionQueue } from './queue';
import { browserSnapshots } from './snapshots';
import type { Guard } from './transaction';

/** The host pins the unlocked file and approves a storage destination.
 * Stage is local only. Wake explicitly on reconnect or after a successful
 * save. Abort the link when the session ends, then reopen from disk.
 */
export function browserRevisionPublisher(db: IDBDatabase, fileId: string, link: RevisionLink, current: Guard) {
    const { vaultId, peer: { key }, identity: { publicKey }, signal, grant } = link;
    current();
    const grantId = grant(vaultId, key);
    check(isDigest(grantId), 'access denied');
    const destination = { key, scope: vaultId, grantId };
    const authorize = (id: string, peer: string) => {
        current();
        if (id === vaultId && key === peer && !signal.aborted && grant(id, peer) === grantId) return grantId;
    };
    const guard = () => check(authorize(vaultId, key), 'access denied');
    const records = browserRevisionQueue(db, fileId, vaultId, guard);
    const snapshots = browserSnapshots(db, fileId, vaultId, guard);
    const queue = revisionQueue(records, snapshots, publicKey, authorize);
    const publisher = revisionPublisher({ ...link, grant: authorize }, queue);
    return {
        stage: (snapshot: RevisionSnapshot) => records.stage(destination, publicKey, snapshot, guard),
        wake: publisher.wake,
        async pending() {
            const rows = await queue.pending(vaultId, key);
            guard();
            check(rows.every(row => row.grantId === grantId), 'stale grant');
            return rows.length;
        },
        stored: (revision: VaultRevision) => records.stored(destination, revision)
    };
}
