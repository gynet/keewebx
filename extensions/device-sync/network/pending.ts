import { check, isDigest, nonce } from '@keewebx/crypto';
import type { AdmissionOffer, NetworkMember } from '@keewebx/mesh';
import { checkInvitationExpiry, type Pair } from '@keewebx/p2p';
import { deviceKey } from '../records';
import { fileTransaction, listRecords, type Guard, type Operation } from '../revisions/transaction';

export interface PendingAdmission {
    readonly kind: 'network-admission/1';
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
        check(record && record.pending?.kind === 'network-admission/1' && record.pending.local === local &&
            Number.isSafeInteger(record.pending.expiry), 'unknown admission');
        checkInvitationExpiry(record.pending.expiry);
        return record;
    }
    return {
        stage(pending: PendingAdmission) {
            const id = nonce();
            const record = structuredClone({ status: 'paired' as const, pending });
            return transaction<string>(true, ({ store, finish }) => {
                store.add(validate(record), key(id));
                finish(id);
            });
        },
        confirm(id: string) {
            return transaction<void>(true, ({ store, read, finish }) => {
                read<PairingRecord | undefined>(store.get(key(id)), value => {
                    const { pending, status } = validate(value);
                    check(status === 'paired', 'already confirmed');
                    store.put({ pending, status: 'approved' }, key(id));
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
                return record.pending;
            };
            const pending = await transaction<PendingAdmission>(false, ({ store, read, finish }) => {
                read<PairingRecord | undefined>(store.get(anchor), value => finish(requireApproval(value)));
            });
            // This record is immutable after confirmation. A canceled record
            // is never re-created under the same key, even for the same device.
            const verify = (value: unknown) => {
                current();
                const match = requireApproval(value as PairingRecord | undefined);
                check(match.commitment === pending.commitment && match.expiry === pending.expiry &&
                    match.role === pending.role && match.peer.key === pending.peer.key &&
                    match.peer.secret === pending.peer.secret, 'changed admission');
            };
            const active = () => transaction<void>(false, ({ store, read, finish }) => {
                read(store.get(anchor), value => { verify(value); finish(); });
            });
            return { pending, anchor, verify, active };
        },
        discard(id: string) {
            return transaction<void>(true, ({ store, finish }) => {
                store.delete(key(id));
                finish();
            });
        }
    };
}
