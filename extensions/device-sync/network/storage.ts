import { check, checkDiscoveryKeys, isDigest, type DiscoveryKeys } from '@keewebx/crypto';
import {
    maxRosterChanges, nextNetworkRecord, shareKey, type NetworkState, type RosterChange, type StoredNetwork
} from '@keewebx/mesh';
import { watchFileTransaction } from 'storage/file-records';
import { networkKey, updateContacts, verifyContact, type AdmissionContact } from './contacts';
import { profileKey, type ProfileBinding } from './trust';
import { deviceKey } from '../records';
import type { Operation } from '../revisions/transaction';

type LocalNetwork = StoredNetwork & { readonly seal?: string };

export function stagedKey(networkId: string, key: string) {
    check(isDigest(networkId) && typeof key === 'string', 'invalid staged key');
    const [originalOwner, shareId] = key.split('/', 2);
    check(shareKey({ originalOwner, shareId }) === key, 'invalid staged key');
    return [...networkKey(networkId), 'initial', key];
}

// Keep staged descendants under the same publication as the initial copy.
// Sharing the same vault again creates an independent set of records.
export function stagedHistoryKeys(networkId: string, key: string) {
    const root = stagedKey(networkId, key);
    const prefix = [...root, 'metadata'];
    return {
        root,
        index: IDBKeyRange.bound(prefix, [...prefix, []]),
        metadata: (id: string) => [...prefix, id],
        payload: (hash: string) => [...root, 'payload', hash]
    };
}

/** The registry verifies signatures. This generation protects local edits,
 * including catalog changes that leave the roster epoch unchanged. */
export function networkStorage(db: IDBDatabase, networkId: string,
    admission?: { readonly anchor: string[]; verify(value: unknown): void; readonly contact?: AdmissionContact },
    profile?: ProfileBinding) {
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

    function stored(row: LocalNetwork | undefined): LocalNetwork {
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
            if (profile) {
                const lookup = store.openCursor(profileKey());
                lookup.onsuccess = () => {
                    try { profile.checkStored(lookup.result); } catch (error) { abort(error); }
                };
                if (mode === 'readwrite') {
                    const device = store.getKey(deviceKey());
                    device.onsuccess = () => {
                        if (!device.result) abort(Error('device identity missing'));
                    };
                }
            }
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
                    const row = cursor ? stored(cursor.value) : undefined;
                    if (profile) profile.checkVersion(row?.generation ?? 0, row?.seal);
                    else check(!row?.seal, 'network profile required');
                    result = run(row, store, abort);
                } catch (error) { abort(error); }
            };
        });
    }

    return {
        anchor: () => [...key],
        async read() {
            let discovery: DiscoveryKeys | undefined;
            let keys: CryptoKeyPair | undefined;
            const saved = await transaction('readonly', (row, store, abort) => {
                if (profile) {
                    const request = store.get(deviceKey());
                    request.onsuccess = () => { keys = request.result; };
                }
                if (row && admission?.contact) {
                    verifyContact(store, row.state.roster, admission.contact, abort, keys => { discovery = keys; });
                }
                return row;
            });
            // Web Crypto may finish after IndexedDB has closed the transaction.
            if (discovery) await checkDiscoveryKeys(discovery);
            if (profile) {
                check(keys, 'device identity missing');
                if (saved) await profile.verifyState(saved.state, keys);
            }
            return saved;
        },

        // Use the snapshot's transaction so another tab cannot rotate the grant
        // between this check and the read or write it protects.
        admit(generation: number, { store, read }: Pick<Operation<unknown>, 'store' | 'read'>, proceed: () => void) {
            check(store.name === 'files' && store.transaction.db.name === db.name, 'wrong network store');
            read<LocalNetwork | undefined>(store.get(key), row => {
                check(row && stored(row).generation === generation, 'stale network generation');
                if (!row.seal) return proceed();
                read(store.get(profileKey()), saved => {
                    check(saved?.signature === row.seal && saved.generation === generation &&
                        saved.networkId === networkId, 'network profile changed');
                    proceed();
                });
            });
        },

        async save(expectedGeneration: number, state: NetworkState, guard: () => void, change?: RosterChange) {
            check(Number.isSafeInteger(expectedGeneration) && expectedGeneration >= 0 &&
                expectedGeneration < Number.MAX_SAFE_INTEGER, 'invalid network generation');
            guard();
            const transition = structuredClone(change);
            const snapshot = structuredClone({ roster: state.roster, shares: state.shares, removed: state.removed });
            validate(snapshot);
            const signed = profile && await profile.prepare(snapshot, expectedGeneration + 1);
            if (signed) guard();
            const committed = await transaction('readwrite', (saved, store, abort) => {
                if ((saved?.generation ?? 0) !== expectedGeneration) return false;
                const row = nextNetworkRecord(saved, snapshot, transition);
                if (!saved || transition) {
                    updateContacts(store, saved?.state.roster, snapshot.roster, admission?.contact);
                }
                // Only an explicit local removal discards a staged download.
                // A stop event must never delete a local copy.
                const previous = new Set(saved?.state.removed);
                for (const id of snapshot.removed) {
                    if (previous.has(id)) continue;
                    const root = stagedKey(networkId, id);
                    store.delete(IDBKeyRange.bound(root, [...root, []]));
                }
                if (signed) store.put(signed, profileKey());
                const write = store.put(signed ? { ...row, seal: signed.signature } : row, key);
                // The write has succeeded but can still be rolled back in this callback.
                write.onsuccess = () => {
                    try { guard(); } catch (error) { abort(error); }
                };
                return true;
            });
            if (committed && signed) profile?.committed(signed);
            return committed;
        }
    };
}
