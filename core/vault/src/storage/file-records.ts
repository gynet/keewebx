// The primary file uses a string key. All associated records use string
// segments under a separate, file-scoped prefix in the same object store.
export function fileRecords(fileId: string, ...path: string[]) {
    if (!fileId || typeof fileId !== 'string') throw Error('Missing file ID');
    const prefix = ['file-data', fileId, ...path];
    return {
        key: (...parts: string[]) => [...prefix, ...parts],
        range(...parts: string[]) {
            const start = [...prefix, ...parts];
            // IndexedDB sorts array components after every string.
            return IDBKeyRange.bound(start, [...start, []], false, true);
        }
    };
}

/** A request can succeed before the transaction fails. Report only the final
 * outcome and preserve the first failure across any subsequent request aborts.
 */
export function watchFileTransaction(tx: IDBTransaction, committed: () => void, failed: (error: unknown) => void) {
    let failure: unknown;
    function abort(error: unknown) {
        if (failure) return;
        // Cache callbacks treat a falsy argument as success, even on rollback.
        failure = error || new Error('File operation failed');
        tx.abort();
    }
    tx.oncomplete = committed;
    tx.onabort = () => failed(failure ?? tx.error ?? new DOMException('File transaction aborted', 'AbortError'));
    tx.onerror = ({ target }) => {
        // A database listener can cancel the default abort. AbortError itself
        // belongs to requests discarded by an ongoing rollback.
        if (target instanceof IDBRequest && target.error?.name !== 'AbortError') abort(target.error);
    };
    return abort;
}
