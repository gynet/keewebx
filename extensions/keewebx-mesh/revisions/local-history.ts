import type { RevisionStore } from '@keewebx/sync/revision';
import { completeLocalHistory } from '@keewebx/sync/revision-history';
import { withVaultLock } from './schedule';
import { browserSnapshots } from './snapshots';
import type { Guard } from './transaction';

/** Share the queue's per-vault slot, but never coalesce distinct local
 * sources. A waiting tab must plan against the preceding tab's commits.
 */
export function completeBrowserHistory(db: IDBDatabase, fileId: string, vaultId: string,
    source: Pick<RevisionStore, 'list' | 'read'>, signal: AbortSignal, current: Guard) {
    function guard() {
        if (signal.aborted) throw signal.reason ?? new DOMException('Cancelled', 'AbortError');
        current();
    }
    return withVaultLock(db.name, fileId, vaultId, signal, () => {
        const target = browserSnapshots(db, fileId, vaultId, guard);
        return completeLocalHistory(vaultId, target, source, guard);
    });
}
