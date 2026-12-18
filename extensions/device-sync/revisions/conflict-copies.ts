import { check, hash, isDigest, nonce } from '@keewebx/crypto';
import { maxBytes } from '@keewebx/p2p/transport';
import { fileRecords } from 'storage/file-records';
import { discardLegacyVisibility, vaultStateKey } from '../records';
import type { VaultState } from '../store';
import { notifyReportCommit } from './report-changes';
import { fileTransaction, listRecords, sameBytes, type Guard } from './transaction';

export interface ConflictCopy {
    readonly id: string;
    readonly head: string;
    readonly source: 'local' | 'incoming';
    readonly saved: number;
}

interface Candidate {
    head: string;
    bytes: ArrayBuffer;
}

function snapshot({ head, bytes }: Candidate) {
    check(isDigest(head) && bytes instanceof ArrayBuffer && bytes.byteLength > 0 &&
        bytes.byteLength <= maxBytes, 'invalid conflict copy');
    return { head, bytes: bytes.slice(0) };
}

/** Recovery for the two-device protocol. These copies are local to one
 * unlocked vault. They have no signed ancestry and cannot enter the upload
 * queue or serve as proof of sync. Keep ciphertext out of list operations.
 */
export function conflictCopies(db: IDBDatabase, fileId: string, vaultId: string, current: Guard) {
    check(isDigest(vaultId), 'vault id');
    const records = fileRecords(fileId, 'conflicts', vaultId);
    const meta = (head: string) => records.key('info', head);
    const payload = (head: string) => records.key('payload', head);

    function stored(cursor: IDBCursorWithValue): ConflictCopy {
        const { head, source, saved, id } = cursor.value;
        check(isDigest(head) && isDigest(id) && Number.isSafeInteger(saved) && saved >= 0 &&
            (source === 'local' || source === 'incoming') &&
            indexedDB.cmp(cursor.key, meta(head)) === 0, 'invalid conflict record');
        return { head, source, saved, id };
    }

    return {
        // The host already opened both KDBX files with the current credentials
        // and checked their roots. Recheck bytes and the grant at commit time.
        async stage(local: Candidate, incoming: Candidate, edit: (state: VaultState, copy: Candidate) => void) {
            current();
            const here = snapshot(local), there = snapshot(incoming);
            check(here.head !== there.head && await hash(here.bytes) === here.head &&
                await hash(there.bytes) === there.head, 'conflict digest');
            return fileTransaction<void>(db, fileId, 'readwrite', current, ({ store, read, finish }) => {
                const state = store.get(vaultStateKey(fileId));
                read(store.get(fileId), bytes => {
                    check(sameBytes(bytes, here.bytes), 'changed on disk');
                    const record: VaultState = state.result;
                    check(record && Array.isArray(record.peers), 'missing grant');
                    discardLegacyVisibility(record);
                    edit(record, there);
                    store.put(record, vaultStateKey(fileId));
                    notifyReportCommit(store, fileId);

                    const saved = Date.now();
                    let remaining = 2;
                    let added = false;
                    function retain({ head, bytes }: Candidate, source: ConflictCopy['source']) {
                        const info = store.openCursor(meta(head));
                        read(store.get(payload(head)), value => {
                            if (info.result) {
                                stored(info.result);
                                check(sameBytes(value, bytes), 'inconsistent conflict copy');
                            } else {
                                check(value === undefined, 'orphaned conflict copy');
                                store.add({ head, source, saved, id: nonce() }, meta(head));
                                store.add(bytes, payload(head));
                                added = true;
                            }
                            if (--remaining === 0) {
                                if (added) notifyReportCommit(store, fileId, 'conflicts');
                                finish();
                            }
                        });
                    }
                    retain(here, 'local');
                    retain(there, 'incoming');
                });
            });
        },
        list() {
            return fileTransaction<ConflictCopy[]>(db, fileId, 'readonly', current,
                operation => listRecords(operation, records.range('info'), stored));
        },
        async read({ head, id }: ConflictCopy) {
            const bytes = await fileTransaction<ArrayBuffer>(db, fileId, 'readonly', current, ({ store, read, finish }) => {
                read(store.openCursor(meta(head)), cursor => {
                    check(cursor && stored(cursor).id === id, 'stale conflict copy');
                    read(store.get(payload(head)), value => finish(snapshot({ head, bytes: value }).bytes));
                });
            });
            check(await hash(bytes) === head, 'conflict digest');
            current();
            return bytes;
        },
        remove({ head, id }: ConflictCopy, allowed: Guard) {
            const guard = () => { current(); allowed(); };
            return fileTransaction<void>(db, fileId, 'readwrite', guard, ({ store, read, finish }) => {
                read(store.openCursor(meta(head)), cursor => {
                    check(cursor && stored(cursor).id === id, 'stale conflict copy');
                    cursor.delete();
                    store.delete(payload(head));
                    notifyReportCommit(store, fileId, 'conflicts');
                    finish();
                });
            });
        }
    };
}
