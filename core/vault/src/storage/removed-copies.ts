import type { IoBrowserCache } from './io-browser-cache';
import { watchFileTransaction } from './file-records';

// Keep the acknowledgement outside the range deleted with the file. Its
// only value is the opening time of the recent row the user chose to remove.
export const removedCopyKey = (id: string) => ['removed-copy', id];

async function openFiles(io: IoBrowserCache): Promise<IDBDatabase> {
    await new Promise<void>((resolve, reject) => io.initDb(error => error ? reject(error) : resolve()));
    if (!io.db) throw new Error('Browser storage is unavailable');
    return io.db;
}

/** A missing file alone can also mean eviction. Only offer a retry for a
 * committed removal with no replacement primary in the same snapshot. */
export async function readRemovedCopies(io: IoBrowserCache): Promise<Map<string, number>> {
    const db = await openFiles(io);
    return new Promise((resolve, reject) => {
        const rows = new Map<string, number>();
        const tx = db.transaction('files');
        watchFileTransaction(tx, () => resolve(rows), reject);
        const store = tx.objectStore('files');
        const request = store.openCursor(IDBKeyRange.bound(['removed-copy'], ['removed-copy', []], false, true));
        request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return;
            const { key, value } = cursor;
            if (Array.isArray(key) && key.length === 2 && typeof key[1] === 'string' && Number.isFinite(value)) {
                const id = key[1];
                const primary = store.getKey(id);
                primary.onsuccess = () => { if (primary.result === undefined) rows.set(id, value); };
            }
            cursor.continue();
        };
    });
}

type ListUpdate = 'removed' | 'changed' | 'retry';

/** Serialize the final check with cache writes. The list lives in localStorage
 * and must commit before the acknowledgement can be discarded. */
export async function finishRemovedCopy(io: IoBrowserCache, id: string, opened: number,
    update: (mode: 'remove' | 'refresh') => ListUpdate): Promise<ListUpdate> {
    const db = await openFiles(io);
    return new Promise((resolve, reject) => {
        const tx = db.transaction('files', 'readwrite', { durability: 'strict' });
        let result: ListUpdate = 'changed';
        const abort = watchFileTransaction(tx, () => resolve(result), error => {
            // A failed acknowledgement cleanup cannot roll back a saved list.
            if (result === 'removed') resolve(result);
            else reject(error);
        });
        const store = tx.objectStore('files');
        const key = removedCopyKey(id);
        const marker = store.get(key);
        const primary = store.getKey(id);
        primary.onsuccess = () => {
            try {
                if (primary.result !== undefined) return;
                if (marker.result === undefined) {
                    // Another page may have finished first. Only refresh the
                    // in-memory list when the persisted entry is also gone.
                    result = update('refresh');
                    return;
                }
                if (marker.result !== opened) return;
                result = update('remove');
                if (result === 'removed') store.delete(key);
            } catch (error) { abort(error); }
        };
    });
}
