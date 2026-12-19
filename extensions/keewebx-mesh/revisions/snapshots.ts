import { check, isDigest } from '@keewebx/crypto';
import {
    revisionGraph, verifyRevision, verifyRevisionSnapshot, type RevisionSnapshot, type VaultRevision
} from '@keewebx/sync/revision';
import type { LocalHistoryTarget } from '@keewebx/sync/revision-history';
import { fileRecords } from 'storage/file-records';
import { notifyReportCommit } from './report-changes';
import { fileTransaction, listRecords, sameBytes, type Guard, type Operation } from './transaction';

export function sameRevision(a: VaultRevision, b: VaultRevision) {
    return a.version === b.version && a.vaultId === b.vaultId && a.revisionId === b.revisionId &&
        a.deviceId === b.deviceId && a.contentHash === b.contentHash && a.timestamp === b.timestamp &&
        a.signature === b.signature && Array.isArray(a.parents) && a.parents.length === b.parents.length &&
        b.parents.every((parent, i) => parent === a.parents[i]);
}

// Parent lists are sorted and deduplicated by revision verification. Two
// independent decisions about the same fork have no unique common base.
export function parallelMerges(a: VaultRevision, b: VaultRevision) {
    return a.revisionId !== b.revisionId && a.parents.length >= 2 && a.parents.length === b.parents.length &&
        a.parents.every((id, i) => id === b.parents[i]);
}

export function snapshotRecords(fileId: string, vaultId: string) {
    check(isDigest(vaultId), 'vault id');
    const records = fileRecords(fileId, 'revisions', vaultId);
    const headKey = records.key('local-head');
    const matchKey = records.key('matching-merge');
    function setHead(store: IDBObjectStore, revisionId: string) {
        store.put(revisionId, headKey);
        store.delete(matchKey);
    }
    function matchedTarget(local: string | undefined, pair: unknown): string | undefined {
        if (local && Array.isArray(pair) && pair.length === 2 && pair[0] === local &&
            isDigest(pair[1]) && pair[1] !== local) return pair[1];
    }
    const metadata = (revisionId: string) => records.key('metadata', revisionId);
    const payload = (contentHash: string) => records.key('payload', contentHash);

    function stored(cursor: IDBCursorWithValue): VaultRevision {
        const row: VaultRevision = cursor.value;
        check(row && isDigest(row.revisionId) && isDigest(row.contentHash) &&
            indexedDB.cmp(cursor.key, metadata(row.revisionId)) === 0, 'wrong revision');
        return row;
    }

    // Run only with detached, verified input. The caller can append an outbox
    // entry before the same transaction commits. Never replace existing bytes.
    function append({ store, read }: Pick<Operation<unknown>, 'store' | 'read'>, { revision, bytes }: RevisionSnapshot,
        next: (previous: VaultRevision | undefined) => void) {
        check(revision.vaultId === vaultId, 'wrong vault');
        const key = metadata(revision.revisionId);
        const blob = payload(revision.contentHash);
        const existing = store.openCursor(key);
        read(store.get(blob), saved => {
            const row = existing.result ? stored(existing.result) : undefined;
            if (saved === undefined) {
                check(!row, 'missing revision payload');
                store.add(bytes, blob);
            } else {
                check(sameBytes(saved, bytes), 'inconsistent revision payload');
            }
            if (!row) {
                store.add(revision, key);
                notifyReportCommit(store, fileId, 'history');
            }
            next(row);
        });
    }
    function collect(operation: Operation<VaultRevision[]>, requirePayloads: boolean) {
        // A history check needs evidence of each payload without loading the
        // files into memory. Identical files share one key.
        const checked = new Set<string>();
        listRecords(operation, records.range('metadata'), cursor => {
            const row = stored(cursor);
            if (requirePayloads && !checked.has(row.contentHash)) {
                checked.add(row.contentHash);
                operation.read(operation.store.getKey(payload(row.contentHash)), key => {
                    check(key !== undefined, 'missing revision payload');
                });
            }
            return row;
        });
    }
    // Metadata is append-only. An insert between inspection and commit
    // can change the chosen parent, common ancestor or entire set of heads.
    function pinIndex(revisions: readonly VaultRevision[]) {
        const expected = revisions.map(row => metadata(row.revisionId));
        const required = new Set(revisions.map(row => row.contentHash));
        return ({ store, read }: Pick<Operation<unknown>, 'store' | 'read'>) => {
            read(store.getAllKeys(records.range('metadata')), keys => {
                check(keys.length === expected.length && keys.every((key, i) =>
                    indexedDB.cmp(key, expected[i]) === 0), 'history changed');
            });
            for (const digest of required) {
                read(store.getKey(payload(digest)), key => check(key !== undefined, 'history changed'));
            }
        };
    }
    return { records, headKey, matchKey, setHead, matchedTarget, metadata, payload, stored, append, collect, pinIndex };
}

export function hasLocalVersions(db: IDBDatabase, fileId: string, vaultId: string, current: Guard) {
    const range = snapshotRecords(fileId, vaultId).records.range('metadata');
    return fileTransaction<boolean>(db, fileId, 'readonly', current, ({ store, read, finish }) => {
        read(store.getKey(range), key => finish(key !== undefined));
    });
}

export async function localVersionGraph(db: IDBDatabase, fileId: string, vaultId: string, current: Guard) {
    const { collect } = snapshotRecords(fileId, vaultId);
    const rows = await fileTransaction<VaultRevision[]>(db, fileId, 'readonly', current, operation => collect(operation, true));
    // revisionGraph verifies the metadata. Keep this separate from the public
    // store's list() so that each record is checked only once.
    return revisionGraph(vaultId, rows, current);
}

/** One local file and one authorized vault per instance. Callers must pin
 * the session, file identity and grant in current(), including after a lock.
 * Only identical ciphertext is deduplicated. Metadata is signed separately.
 */
export function browserSnapshots(db: IDBDatabase, fileId: string, vaultId: string, current: Guard,
    admit?: (operation: Pick<Operation<unknown>, 'store' | 'read'>, proceed: () => void) => void): LocalHistoryTarget {
    const { metadata, payload, stored, append, collect } = snapshotRecords(fileId, vaultId);
    function transaction<T>(mode: 'readonly' | 'readwrite', guard: Guard, work: (operation: Operation<T>) => void) {
        return fileTransaction<T>(db, fileId, mode, guard, operation => {
            if (admit) admit(operation, () => work(operation));
            else work(operation);
        });
    }

    async function readSnapshot(id: string, revisionId: string) {
        check(id === vaultId && isDigest(revisionId), 'wrong revision');
        const snapshot = await transaction<RevisionSnapshot | undefined>('readonly', current,
            ({ store, read, finish }) => {
                read(store.openCursor(metadata(revisionId)), cursor => {
                    if (!cursor) return finish(undefined);
                    const revision = stored(cursor);
                    read(store.get(payload(revision.contentHash)), bytes => finish({ revision, bytes }));
                });
            });
        const verified = snapshot && await verifyRevisionSnapshot(vaultId, snapshot);
        current();
        return verified;
    }

    async function list(id: string, requirePayloads: boolean) {
        check(id === vaultId, 'wrong vault');
        const rows = await transaction<VaultRevision[]>('readonly', current, operation => collect(operation, requirePayloads));
        const verified = [];
        for (const row of rows) {
            verified.push(await verifyRevision(vaultId, row));
            current();
        }
        return verified;
    }

    return {
        read: readSnapshot,
        list: id => list(id, false),
        listRequiringPayloads: id => list(id, true),
        async putIfAbsent(input, authorized) {
            const guard = () => { current(); authorized(); };
            guard();
            const snapshot = await verifyRevisionSnapshot(vaultId, input);
            const original = await transaction<VaultRevision | undefined>('readwrite', guard,
                operation => append(operation, snapshot, operation.finish));
            // A duplicate may have a different signature. Authenticate the row we kept.
            if (original) {
                guard();
                check(original.contentHash === snapshot.revision.contentHash, 'wrong revision payload');
                await verifyRevision(vaultId, original);
            }
            guard();
        }
    };
}
