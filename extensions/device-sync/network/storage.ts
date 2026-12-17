import { check, isDigest } from '@keewebx/crypto';
import { shareKey, type NetworkState } from '@keewebx/mesh';
import { watchFileTransaction } from 'storage/file-records';
import type { Operation } from '../revisions/transaction';

interface StoredNetwork {
    generation: number;
    state: NetworkState;
}

const namespace = 'device-sync-network';

export function stagedKey(networkId: string, key: string) {
    check(isDigest(networkId) && typeof key === 'string', 'invalid staged key');
    const [originalOwner, shareId] = key.split('/', 2);
    check(shareKey({ originalOwner, shareId }) === key, 'invalid staged key');
    return [namespace, networkId, 'initial', key];
}

/** The registry verifies signatures. This generation protects local edits,
 * including catalog changes that leave the roster epoch unchanged. */
export function networkStorage(db: IDBDatabase, networkId: string) {
    check(isDigest(networkId), 'network id');
    // Outside both the file cleanup range and the legacy pairing cursor.
    const key = [namespace, networkId];

    function validate(state: NetworkState) {
        check(state?.roster?.networkId === networkId && Array.isArray(state.shares) &&
            Array.isArray(state.removed), 'invalid network state');
        const shared = new Set<string>();
        for (const event of state.shares) {
            check(event?.networkId === networkId, 'wrong share network');
            if (event.kind === 'shared') shared.add(shareKey(event));
        }
        for (const id of state.removed) check(typeof id === 'string' && shared.has(id), 'invalid local removal');
    }

    function stored(row: StoredNetwork | undefined): StoredNetwork {
        check(row && Number.isSafeInteger(row.generation) && row.generation > 0, 'invalid network generation');
        validate(row.state);
        return row;
    }

    function transaction<T>(mode: 'readonly' | 'readwrite', run: (saved: StoredNetwork | undefined,
        store: IDBObjectStore, abort: (error: unknown) => void) => T): Promise<T> {
        return new Promise((resolve, reject) => {
            const tx = db.transaction('files', mode, { durability: 'strict' });
            const store = tx.objectStore('files');
            let result: T;
            const abort = watchFileTransaction(tx, () => resolve(result), reject);
            // A stored undefined is corruption, not an absent record.
            const request = store.openCursor(key);
            request.onsuccess = () => {
                try {
                    const cursor = request.result;
                    result = run(cursor ? stored(cursor.value) : undefined, store, abort);
                } catch (error) { abort(error); }
            };
        });
    }

    return {
        anchor: () => [...key],
        read: () => transaction('readonly', saved => saved),

        // Use the snapshot's transaction so another tab cannot rotate the grant
        // between this check and the read or write it protects.
        admit(generation: number, { store, read }: Pick<Operation<unknown>, 'store' | 'read'>, proceed: () => void) {
            check(store.name === 'files' && store.transaction.db.name === db.name, 'wrong network store');
            read<StoredNetwork | undefined>(store.get(key), row => {
                check(row && stored(row).generation === generation, 'stale network generation');
                proceed();
            });
        },

        async save(expectedGeneration: number, state: NetworkState, guard: () => void): Promise<boolean> {
            check(Number.isSafeInteger(expectedGeneration) && expectedGeneration >= 0 &&
                expectedGeneration < Number.MAX_SAFE_INTEGER, 'invalid network generation');
            guard();
            const snapshot = structuredClone({ roster: state.roster, shares: state.shares, removed: state.removed });
            validate(snapshot);
            return transaction('readwrite', (saved, store, abort) => {
                if ((saved?.generation ?? 0) !== expectedGeneration) return false;
                // Only an explicit local removal discards a staged download.
                // A stop event must never delete a local copy.
                const previous = new Set(saved?.state.removed);
                for (const id of snapshot.removed) {
                    if (!previous.has(id)) store.delete(stagedKey(networkId, id));
                }
                const write = store.put({ generation: expectedGeneration + 1, state: snapshot }, key);
                // The write has succeeded but can still be rolled back in this callback.
                write.onsuccess = () => {
                    try { guard(); } catch (error) { abort(error); }
                };
                return true;
            });
        }
    };
}
