import { check, checkDiscoveryKeys, isDigest, type DiscoveryKeys } from '@keewebx/crypto';
import { maxRosterChanges, shareKey, type NetworkState, type SignedRoster } from '@keewebx/mesh';
import { watchFileTransaction } from 'storage/file-records';
import { networkKey, updateContacts, verifyContact, type AdmissionContact } from './contacts';
import type { Operation } from '../revisions/transaction';

interface StoredNetwork {
    generation: number;
    state: NetworkState;
    previous?: readonly SignedRoster[];
}

export function stagedKey(networkId: string, key: string) {
    check(isDigest(networkId) && typeof key === 'string', 'invalid staged key');
    const [originalOwner, shareId] = key.split('/', 2);
    check(shareKey({ originalOwner, shareId }) === key, 'invalid staged key');
    return [...networkKey(networkId), 'initial', key];
}

/** The registry verifies signatures. This generation protects local edits,
 * including catalog changes that leave the roster epoch unchanged. */
export function networkStorage(db: IDBDatabase, networkId: string,
    admission?: { readonly anchor: string[]; verify(value: unknown): void; readonly contact?: AdmissionContact }) {
    check(isDigest(networkId), 'network id');
    // Outside both the file cleanup range and the legacy pairing cursor.
    const key = networkKey(networkId);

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
        check(row.previous === undefined || (Array.isArray(row.previous) && row.previous.length <= maxRosterChanges),
            'invalid network history');
        return row;
    }

    function transaction<T>(mode: 'readonly' | 'readwrite', run: (saved: StoredNetwork | undefined,
        store: IDBObjectStore, abort: (error: unknown) => void) => T): Promise<T> {
        return new Promise((resolve, reject) => {
            const tx = db.transaction('files', mode, { durability: 'strict' });
            const store = tx.objectStore('files');
            let result: T;
            const abort = watchFileTransaction(tx, () => resolve(result), reject);
            // When enrolling, check the pairing receipt in the same transaction
            // as the roster. A cancellation in another tab must win if it committed first.
            if (admission) {
                const receipt = store.get(admission.anchor);
                receipt.onsuccess = () => {
                    try { admission.verify(receipt.result); } catch (error) { abort(error); }
                };
            }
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
        async read() {
            let discovery: DiscoveryKeys | undefined;
            const saved = await transaction('readonly', (row, store, abort) => {
                if (row && admission?.contact) {
                    verifyContact(store, row.state.roster, admission.contact, abort, keys => { discovery = keys; });
                }
                return row;
            });
            // Web Crypto may finish after IndexedDB has closed the transaction.
            if (discovery) await checkDiscoveryKeys(discovery);
            return saved;
        },

        // Use the snapshot's transaction so another tab cannot rotate the grant
        // between this check and the read or write it protects.
        admit(generation: number, { store, read }: Pick<Operation<unknown>, 'store' | 'read'>, proceed: () => void) {
            check(store.name === 'files' && store.transaction.db.name === db.name, 'wrong network store');
            read<StoredNetwork | undefined>(store.get(key), row => {
                check(row && stored(row).generation === generation, 'stale network generation');
                proceed();
            });
        },

        async save(expectedGeneration: number, state: NetworkState, guard: () => void,
            superseded: readonly SignedRoster[] = []): Promise<boolean> {
            check(Number.isSafeInteger(expectedGeneration) && expectedGeneration >= 0 &&
                expectedGeneration < Number.MAX_SAFE_INTEGER, 'invalid network generation');
            guard();
            check(Array.isArray(superseded) && superseded.length <= maxRosterChanges, 'invalid network history');
            const updates = structuredClone(superseded);
            const snapshot = structuredClone({ roster: state.roster, shares: state.shares, removed: state.removed });
            validate(snapshot);
            return transaction('readwrite', (saved, store, abort) => {
                if ((saved?.generation ?? 0) !== expectedGeneration) return false;
                if (saved) {
                    const start = saved.state.roster.epoch;
                    check(snapshot.roster.epoch === start + updates.length &&
                        updates.every((entry, index) => entry.networkId === networkId && entry.epoch === start + index),
                        'invalid network history');
                } else check(!updates.length, 'unexpected network history');
                if (!saved || updates.length) {
                    updateContacts(store, saved?.state.roster, snapshot.roster, admission?.contact);
                }
                const history = [...(saved?.previous ?? []), ...updates].slice(-maxRosterChanges);
                // Only an explicit local removal discards a staged download.
                // A stop event must never delete a local copy.
                const previous = new Set(saved?.state.removed);
                for (const id of snapshot.removed) {
                    if (!previous.has(id)) store.delete(stagedKey(networkId, id));
                }
                const row: StoredNetwork = { generation: expectedGeneration + 1, state: snapshot };
                if (history.length) row.previous = history;
                const write = store.put(row, key);
                // The write has succeeded but can still be rolled back in this callback.
                write.onsuccess = () => {
                    try { guard(); } catch (error) { abort(error); }
                };
                return true;
            });
        }
    };
}
