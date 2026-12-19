import { check } from '@keewebx/crypto';
import type { PrivateNetwork } from '@keewebx/mesh';
import type { VaultRevision } from '@keewebx/sync/revision';
import { planRepair } from '@keewebx/sync/revision-history';
import { withVaultLock } from '../revisions/schedule';
import { browserSnapshots, localVersionGraph, snapshotRecords } from '../revisions/snapshots';
import { fileTransaction, sameBytes, type CheckWrite } from '../revisions/transaction';
import { stagedHistory } from './history';
import { existingRegistry } from './registry';
import type { OpenHistory } from './repair';
import { initialCopy, publishInitialCopy } from './replicas';

export interface Publication {
    readonly head: string;
    readonly roster: string;
    readonly generation: number;
    readonly count: number;
    readonly remaining: number;
}

// Follow just the selected tip. A different branch in the same vault is
// not part of this choice, even if the same person created both versions.
async function plan(db: IDBDatabase, network: PrivateNetwork, history: OpenHistory, head: string,
    revisions: readonly VaultRevision[]) {
    const { vaultId, current } = history;
    const { deviceId, roster } = network;
    if (roster.member(deviceId)?.role !== 'member') return;
    const { required, unavailable } = planRepair({ revisions: [], pending: [], missing: [head] }, revisions);
    if (unavailable.length || !required.length) return;
    const selected = new Set(required);
    for (const row of revisions) {
        if (!selected.has(row.revisionId)) continue;
        if (row.deviceId !== deviceId || (!row.parents.length && row.revisionId !== required[0])) return;
    }
    const shares = network.shares.filter(share => share.vaultId === vaultId);
    const [share] = shares;
    const stored = new Set<string>();
    if (share) {
        if (shares.length !== 1 || share.originalOwner !== deviceId || share.initialRevisionId !== required[0]) return;
        if (await initialCopy(db, network, share).read()) {
            stored.add(share.initialRevisionId);
            for (const row of await stagedHistory(db, network, share).list()) stored.add(row.revisionId);
        }
    }
    current();
    return { share, required, stored };
}

/** Inspect an already selected local branch without enrolling or sending anything. */
export async function previewPublication(db: IDBDatabase, history: OpenHistory, head: string,
    revisions: readonly VaultRevision[]): Promise<Publication | undefined> {
    const network = await existingRegistry(db, history.current);
    if (!network) return;
    try {
        const result = await plan(db, network, history, head, revisions);
        if (!result) return;
        const { required, stored } = result;
        return { head, roster: network.roster.digest, generation: network.generation,
            count: required.length, remaining: required.filter(id => !stored.has(id)).length };
    } finally { network.close(); }
}

/** Prepare immutable copies locally. A later explicit repair exchanges them.
 * Reopening the catalog inside the lock allows a retry to skip committed parents. */
export function publishBranchHistory(db: IDBDatabase, history: OpenHistory, expected: Publication, signal: AbortSignal) {
    const { fileId, vaultId } = history;
    const current = () => { signal.throwIfAborted(); history.current(); };
    return withVaultLock(db.name, fileId, vaultId, signal, async () => {
        const network = await existingRegistry(db, current);
        check(network, 'no shared catalog');
        try {
            const { head, count, roster } = expected;
            check(network.roster.digest === roster && network.generation === expected.generation, 'catalog changed');
            const graph = await localVersionGraph(db, fileId, vaultId, current);
            check(graph.heads.includes(head), 'branch changed');
            const result = await plan(db, network, { fileId, vaultId, current }, head, graph.revisions);
            check(result && result.required.length === count, 'branch changed');
            const { required, stored } = result;
            const local = browserSnapshots(db, fileId, vaultId, current);
            async function read(id: string) {
                const copy = await local.read(vaultId, id);
                check(copy, 'missing local version');
                return copy;
            }
            const tip = await read(head);
            const { headKey } = snapshotRecords(fileId, vaultId);
            // Other tabs can save outside the delivery lock. Pin the head
            // inside each write and compare primary bytes at both boundaries.
            const pin: CheckWrite = ({ store, read }) => {
                read(store.get(headKey), selected => check(selected === head, 'local version changed'));
            };
            const checkPrimary = () => fileTransaction<void>(db, fileId, 'readonly', current, op => {
                pin(op);
                op.read(op.store.get(fileId), bytes => {
                    check(sameBytes(bytes, tip.bytes), 'local version changed');
                    op.finish();
                });
            });
            await checkPrimary();
            const [root, ...descendants] = required;
            const share = result.share && stored.has(root) ? result.share :
                await publishInitialCopy(db, network, root === head ? tip : await read(root), current, pin);
            const staged = stagedHistory(db, network, share);
            for (const id of descendants) {
                if (!stored.has(id)) await staged.save(id === head ? tip : await read(id), current, pin);
            }
            await checkPrimary();
        } finally { network.close(); }
    });
}
