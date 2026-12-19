import { notifyFileCommit, watchFileChanges } from 'storage/file-changes';

type Change = 'enqueue' | 'update' | 'history' | 'conflicts' | 'publication';

export function notifyReportCommit(store: IDBObjectStore, fileId: string, change: Change = 'update') {
    // Enqueueing refreshes the report. New history also refreshes the
    // expanded review, even if the primary changed in the same commit.
    const topic = change === 'enqueue' ? 'update' : change === 'history' ? 'primary' : change;
    notifyFileCommit(store, fileId, change, topic);
}

export function watchReport(db: IDBDatabase, fileId: string, refresh: () => void, filter?: Change | 'review') {
    return watchFileChanges(db, fileId, refresh, kind => {
        // Removal invalidates every view but must never start a delivery.
        if (kind === 'removed') return filter !== 'enqueue';
        if (filter === 'review') return kind === 'history' || kind === 'primary';
        return filter ? kind === filter : kind === 'enqueue' || kind === 'update';
    });
}
