import { check } from '@keewebx/crypto';
import { watchFileTransaction } from 'storage/file-records';

export type Guard = () => void;

interface Operation<T> {
    store: IDBObjectStore;
    read<V>(request: IDBRequest<V>, next: (value: V) => void): void;
    finish(value: T): void;
}

// Keep the transaction alive through IndexedDB requests only. Await crypto
// outside the transaction to avoid an early auto-commit between requests.
export function fileTransaction<T>(db: IDBDatabase, fileId: string, mode: 'readonly' | 'readwrite',
    current: Guard, work: (operation: Operation<T>) => void): Promise<T> {
    return new Promise((resolve, reject) => {
        current();
        const tx = db.transaction('files', mode, { durability: 'strict' });
        const store = tx.objectStore('files');
        let result: T;
        let finished = false;
        const abort = watchFileTransaction(tx, () => {
            if (!finished) return reject(Error('Incomplete transaction'));
            try {
                if (mode === 'readonly') current();
                resolve(result);
            } catch (error) {
                reject(error);
            }
        }, reject);
        function read<V>(request: IDBRequest<V>, next: (value: V) => void) {
            request.onsuccess = () => {
                try {
                    current();
                    next(request.result);
                } catch (error) {
                    abort(error);
                }
            };
        }
        function finish(value: T) {
            result = value;
            if (mode === 'readonly') {
                finished = true;
                return;
            }
            // Queue a final lease check behind the writes, before commit.
            read(store.getKey(fileId), key => {
                check(key === fileId, 'file no longer stored');
                finished = true;
            });
        }
        // A removal committed before us must never recreate orphaned history.
        read(store.getKey(fileId), key => {
            check(key === fileId, 'file no longer stored');
            work({ store, read, finish });
        });
    });
}

/** Validate each key/value pair before moving the cursor or returning any rows. */
export function listRecords<T>(db: IDBDatabase, fileId: string, current: Guard,
    range: IDBKeyRange, decode: (cursor: IDBCursorWithValue) => T): Promise<T[]> {
    return fileTransaction<T[]>(db, fileId, 'readonly', current, ({ store, read, finish }) => {
        const entries: T[] = [];
        read(store.openCursor(range), cursor => {
            if (!cursor) return finish(entries);
            entries.push(decode(cursor));
            cursor.continue();
        });
    });
}
