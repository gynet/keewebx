import { check, generateDiscoveryKeys, isDigest, nonce, type DiscoveryKeys } from '@keewebx/crypto';
import type { AdmissionOffer, NetworkMember } from '@keewebx/mesh';
import { checkInvitationExpiry, type Pair } from '@keewebx/p2p';
import { deviceKey } from '../records';
import { fileTransaction, listRecords, type Guard, type Operation } from '../revisions/transaction';

export interface PendingAdmission {
    readonly kind: 'network-admission/2';
    readonly local: string;
    readonly peer: Pair;
    readonly role: NetworkMember['role'];
    readonly expiry: number;
    readonly commitment: string;
    /** Only the device issuing the invitation may supply the network. */
    readonly offer?: AdmissionOffer;
}

interface PairingRecord {
    readonly status: 'paired' | 'approved';
    readonly pending: PendingAdmission;
    readonly discovery?: DiscoveryKeys;
}

/** An in-progress handshake is never a saved device or a network grant.
 * Each attempt gets a unique local key. Only confirmation of both pairing
 * receipts makes it resumable. Forgetting a pending attempt does not remove
 * an already admitted member; that requires a signed roster change.
 */
export function browserAdmissions(db: IDBDatabase, local: string, current: Guard) {
    const prefix = ['device-sync-admission', local];
    function key(id: string) {
        check(isDigest(id), 'admission id');
        return [...prefix, id];
    }
    function transaction<T>(write: boolean, work: (op: Operation<T>) => void) {
        return fileTransaction(db, deviceKey(), write ? 'readwrite' : 'readonly', current, work);
    }
    function validate(record: PairingRecord | undefined) {
        check(record && record.pending?.kind === 'network-admission/2' && record.pending.local === local &&
            Number.isSafeInteger(record.pending.expiry), 'unknown admission');
        checkInvitationExpiry(record.pending.expiry);
        return record;
    }
    return {
        async stage(pending: PendingAdmission) {
            const id = nonce();
            const snapshot = structuredClone(pending);
            // A lost receipt must reuse this admission's key across restarts.
            // Never derive it from the signing identity or the invitation.
            const discovery = snapshot.offer ? undefined : await generateDiscoveryKeys();
            const record = { status: 'paired' as const, pending: snapshot, discovery };
            return transaction<string>(true, ({ store, finish }) => {
                store.add(validate(record), key(id));
                finish(id);
            });
        },
        confirm(id: string) {
            return transaction<void>(true, ({ store, read, finish }) => {
                read<PairingRecord | undefined>(store.get(key(id)), value => {
                    const { pending, status, discovery } = validate(value);
                    check(status === 'paired', 'already confirmed');
                    store.put({ pending, status: 'approved', discovery }, key(id));
                    finish();
                });
            });
        },
        // Prune expired secrets on startup/resume even if the pairing page
        // was closed before the other device saved its half.
        pending() {
            return transaction<string[]>(true, op =>
                listRecords(op, IDBKeyRange.bound(prefix, [...prefix, []]), cursor => {
                    const record: PairingRecord = cursor.value;
                    if (record?.pending?.expiry <= Date.now()) {
                        cursor.delete();
                        return;
                    }
                    if (record?.pending?.kind !== 'network-admission/2') return;
                    const { status } = validate(record);
                    const id = (cursor.key as string[])[2];
                    check(indexedDB.cmp(cursor.key, key(id)) === 0, 'admission key');
                    if (status === 'approved') return id;
                }));
        },
        async approved(id: string) {
            const anchor = key(id);
            const requireApproval = (value: PairingRecord | undefined) => {
                const record = validate(value);
                check(record.status === 'approved', 'pairing incomplete');
                return record;
            };
            const { pending, discovery } = await transaction<PairingRecord>(false, ({ store, read, finish }) => {
                read<PairingRecord | undefined>(store.get(anchor), value => finish(requireApproval(value)));
            });
            // This record is immutable after confirmation. A canceled record
            // is never re-created under the same key, even for the same device.
            const verify = (value: unknown) => {
                current();
                const { pending: match, discovery: saved } = requireApproval(value as PairingRecord | undefined);
                check(saved?.publicKey === discovery?.publicKey && match.commitment === pending.commitment &&
                    match.expiry === pending.expiry &&
                    match.role === pending.role && match.peer.key === pending.peer.key &&
                    match.peer.secret === pending.peer.secret, 'changed admission');
            };
            const active = () => transaction<void>(false, ({ store, read, finish }) => {
                read(store.get(anchor), value => { verify(value); finish(); });
            });
            return { pending, discovery, anchor, verify, active };
        },
        discard(id: string) {
            return transaction<void>(true, ({ store, finish }) => {
                store.delete(key(id));
                finish();
            });
        }
    };
}
