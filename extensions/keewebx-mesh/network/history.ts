import { check, isDigest } from '@keewebx/crypto';
import { shareKey, type PrivateNetwork, type ShareKey } from '@keewebx/mesh';
import { verifyRevision, verifyRevisionSnapshot, type RevisionSnapshot, type VaultRevision } from '@keewebx/sync/revision';
import { planCompletion } from '@keewebx/sync/revision-history';
import { fileTransaction, listRecords, sameBytes, type CheckWrite, type Guard, type Operation } from '../revisions/transaction';
import { networkStorage, stagedHistoryKeys } from './storage';

/** Only explicitly staged descendants of this publication are eligible.
 * The initial copy stays in its own record, outside the history index. */
export function stagedHistory(db: IDBDatabase, network: PrivateNetwork, key: ShareKey) {
    const { share, guard } = network.transfer(key);
    const { networkId, vaultId, initialRevisionId, originalOwner } = share;
    const control = networkStorage(db, networkId);
    const { root, index, metadata, payload } = stagedHistoryKeys(networkId, shareKey(share));

    function transaction<T>(mode: 'readonly' | 'readwrite', current: Guard, work: (op: Operation<T>) => void) {
        return fileTransaction<T>(db, control.anchor(), mode, current,
            op => control.admit(network.generation, op, () => work(op)));
    }

    function descendant(row: VaultRevision, id: string) {
        check(row && row.vaultId === vaultId && row.deviceId === originalOwner && row.parents.length > 0 &&
            row.revisionId === id && id !== initialRevisionId && isDigest(row.contentHash), 'wrong staged revision');
    }

    async function list(): Promise<readonly VaultRevision[]> {
        const rows = await transaction<VaultRevision[]>('readonly', guard, op => {
            const checked = new Set<string>();
            listRecords(op, index, cursor => {
                const row: VaultRevision = cursor.value;
                check(row && isDigest(row.revisionId) && indexedDB.cmp(cursor.key, metadata(row.revisionId)) === 0,
                    'wrong staged revision');
                descendant(row, row.revisionId);
                if (!checked.size) op.read(op.store.getKey(root), key => check(key !== undefined, 'missing initial revision'));
                if (!checked.has(row.contentHash)) {
                    checked.add(row.contentHash);
                    op.read(op.store.getKey(payload(row.contentHash)), key => check(key !== undefined, 'missing revision payload'));
                }
                return row;
            });
        });
        const verified = new Map<string, VaultRevision>();
        for (const row of rows) {
            verified.set(row.revisionId, await verifyRevision(vaultId, row));
            guard();
        }
        // Use the same ancestor-first order as local repair. Every path must
        // terminate at this publication's initial version.
        const initial = { revisionId: initialRevisionId, parents: [] };
        const plan = planCompletion({ revisions: [initial], missing: [], pending: [] }, [...verified.values()]);
        check(!plan.unavailable.length, 'missing staged parent');
        const ready = new Set([initialRevisionId]);
        return Object.freeze(plan.required.map(id => {
            const row = verified.get(id)!;
            check(row.parents.every(parent => ready.has(parent)), 'missing staged parent');
            ready.add(id);
            return row;
        }));
    }

    async function describe(id: string) {
        check(isDigest(id), 'wrong revision');
        const row = await transaction<VaultRevision | undefined>('readonly', guard, op =>
            op.read(op.store.get(metadata(id)), op.finish));
        if (row === undefined) return;
        descendant(row, id);
        const verified = await verifyRevision(vaultId, row);
        guard();
        return verified;
    }

    async function read(id: string): Promise<RevisionSnapshot | undefined> {
        check(isDigest(id), 'wrong revision');
        const snapshot = await transaction<RevisionSnapshot | undefined>('readonly', guard, op => {
            op.read<VaultRevision | undefined>(op.store.get(metadata(id)), revision => {
                if (revision === undefined) return op.finish(undefined);
                descendant(revision, id);
                op.read(op.store.get(payload(revision.contentHash)), bytes => op.finish({ revision, bytes }));
            });
        });
        if (!snapshot) return;
        const verified = await verifyRevisionSnapshot(vaultId, snapshot);
        guard();
        return verified;
    }

    async function save(snapshot: RevisionSnapshot, current: Guard, checkWrite?: CheckWrite) {
        const active = () => { guard(); current(); };
        active();
        const { revision, bytes } = await verifyRevisionSnapshot(vaultId, snapshot);
        const { revisionId, contentHash, parents } = revision;
        descendant(revision, revisionId);
        await transaction<void>('readwrite', active, op => {
            checkWrite?.(op);
            const { store } = op;
            op.read(store.getKey(root), key => check(key !== undefined, 'missing initial revision'));
            for (const id of parents) {
                if (id === initialRevisionId) continue;
                op.read<VaultRevision | undefined>(store.get(metadata(id)), parent => {
                    check(parent, 'missing staged parent');
                    descendant(parent, id);
                    op.read(store.getKey(payload(parent.contentHash)), key => check(key !== undefined, 'missing parent payload'));
                });
            }
            const existing = store.getKey(metadata(revisionId));
            const blob = payload(contentHash);
            op.read(store.get(blob), saved => {
                if (saved === undefined) {
                    check(existing.result === undefined, 'missing revision payload');
                    store.add(bytes, blob);
                } else check(sameBytes(saved, bytes), 'inconsistent revision payload');
                if (existing.result === undefined) store.add(revision, metadata(revisionId));
                op.finish();
            });
        });
        active();
        check(await read(revisionId), 'missing staged revision');
        active();
    }

    return { list, describe, read, save };
}
