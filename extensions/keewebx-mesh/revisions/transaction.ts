import { check } from '@keewebx/crypto';
import { watchFileTransaction } from 'storage/file-records';

export type Guard = () => void;

export class MissingFileError extends Error {
    constructor() { super('file no longer stored'); }
}

export function sameBytes(left: unknown, right: ArrayBuffer) {
    if (!(left instanceof ArrayBuffer) || left.byteLength !== right.byteLength) return false;
    const saved = new Uint8Array(left);
    const expected = new Uint8Array(right);
    for (let i = 0; i < saved.length; i++) {
        if (saved[i] !== expected[i]) return false;
    }
    return true;
}

export interface Operation<T> {
    store: IDBObjectStore;
    read<V>(request: IDBRequest<V>, next: (value: V) => void): void;
    finish(value: T): void;
}

export type CheckWrite = (operation: Pick<Operation<void>, 'store' | 'read'>) => void;

export function requestReader(current: Guard, abort: (error: unknown) => void) {
    return function read<V>(request: IDBRequest<V>, next: (value: V) => void) {
        request.onsuccess = () => {
            try {
                current();
                next(request.result);
            } catch (error) {
                abort(error);
            }
        };
    };
}

// Anchor writes to the existing primary file or network record.
// Keep the transaction alive through IndexedDB requests only. Await crypto
// outside the transaction to avoid an early auto-commit between requests.
export function fileTransaction<T>(db: IDBDatabase, anchor: string | string[], mode: 'readonly' | 'readwrite',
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
        const read = requestReader(current, abort);
        function finish(value: T) {
            result = value;
            if (mode === 'readonly') {
                finished = true;
                return;
            }
            // Queue a final lease check behind the writes, before commit.
            read(store.getKey(anchor), key => {
                check(key !== undefined && indexedDB.cmp(key, anchor) === 0, 'file no longer stored');
                finished = true;
            });
        }
        // A removal committed before us must never recreate orphaned history.
        read(store.getKey(anchor), key => {
            if (key === undefined && typeof anchor === 'string') throw new MissingFileError();
            check(key !== undefined && indexedDB.cmp(key, anchor) === 0, 'file no longer stored');
            work({ store, read, finish });
        });
    });
}

/** Validate each key/value pair before moving the cursor or returning any rows. */
export function listRecords<T>({ store, read, finish }: Operation<T[]>, range: IDBKeyRange,
    decode: (cursor: IDBCursorWithValue) => T | undefined) {
    const entries: T[] = [];
    read(store.openCursor(range), cursor => {
        if (!cursor) return finish(entries);
        const row = decode(cursor);
        if (row !== undefined) entries.push(row);
        cursor.continue();
    });
}
