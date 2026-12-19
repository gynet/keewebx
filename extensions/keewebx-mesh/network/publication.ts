import { check } from '@keewebx/crypto';
import { shareKey, type PrivateNetwork } from '@keewebx/mesh';
import type { VaultRevision } from '@keewebx/sync/revision';
import { planPublication } from '../revisions/publication-plan';
import { notifyReportCommit } from '../revisions/report-changes';
import { withVaultLock } from '../revisions/schedule';
import { browserSnapshots, hasLocalVersions, localVersionGraph, snapshotRecords } from '../revisions/snapshots';
import { fileTransaction, sameBytes, type CheckWrite } from '../revisions/transaction';
import { stagedHistory } from './history';
import { existingRegistry } from './registry';
import type { OpenHistory } from './repair';
import { initialCopy, publishInitialCopy } from './replicas';
import { networkStorage, stagedKey } from './storage';

export interface Publication {
    readonly head: string;
    readonly roster: string;
    readonly generation: number;
    readonly count: number;
    readonly remaining: number;
}

// A second import can have the same vault ID. Require the published root
// in this file's own history and its staged copy in the active catalog.
// This says nothing about the current edit or delivery to another editor.
export async function hasPublishedHistory(db: IDBDatabase, { fileId, vaultId, current }: OpenHistory) {
    if (!await hasLocalVersions(db, fileId, vaultId, current)) return false;
    const network = await existingRegistry(db, current);
    if (!network) return false;
    try {
        const { deviceId, generation, roster: { list: { networkId } } } = network;
        const shares = network.shares.filter(share => share.vaultId === vaultId);
        if (shares.length !== 1 || shares[0].originalOwner !== deviceId) return false;
        const [share] = shares;
        const root = snapshotRecords(fileId, vaultId).metadata(share.initialRevisionId);
        const staged = stagedKey(networkId, shareKey(share));
        return await fileTransaction<boolean>(db, fileId, 'readonly', current, op =>
            networkStorage(db, networkId).admit(generation, op, () => {
                const local = op.store.getKey(root);
                op.read(op.store.getKey(staged), key => op.finish(local.result !== undefined && key !== undefined));
            }));
    } finally { network.close(); }
}

async function plan(db: IDBDatabase, network: PrivateNetwork, history: OpenHistory, head: string,
    revisions: readonly VaultRevision[]) {
    const { vaultId, current } = history;
    const { deviceId, roster } = network;
    if (roster.member(deviceId)?.role !== 'member') return;
    const branch = planPublication(head, deviceId, revisions);
    if (!branch) return;
    const shares = network.shares.filter(share => share.vaultId === vaultId);
    const [share] = shares;
    const stored = new Set<string>();
    if (share) {
        if (shares.length !== 1 || share.originalOwner !== deviceId || share.initialRevisionId !== branch.root) return;
        if (await initialCopy(db, network, share).read()) {
            stored.add(share.initialRevisionId);
            for (const row of await stagedHistory(db, network, share).list()) stored.add(row.revisionId);
        }
    }
    current();
    return { share, root: branch.root, count: branch.count, ...branch.pending(stored) };
}

/** Inspect an already selected local branch without enrolling or sending anything. */
export async function previewPublication(db: IDBDatabase, history: OpenHistory, head: string,
    revisions: readonly VaultRevision[]): Promise<Publication | undefined> {
    const network = await existingRegistry(db, history.current);
    if (!network) return;
    try {
        const result = await plan(db, network, history, head, revisions);
        if (!result) return;
        const { count, remaining } = result;
        return { head, roster: network.roster.digest, generation: network.generation, count, remaining };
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
            check(result && result.count === count, 'branch changed');
            const { root, needsInitial, versions } = result;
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
            const share = result.share && !needsInitial ? result.share :
                await publishInitialCopy(db, network, root === head ? tip : await read(root), current, op => {
                    pin(op);
                    notifyReportCommit(op.store, fileId, 'publication');
                });
            const staged = stagedHistory(db, network, share);
            for (const id of versions) {
                await staged.save(id === head ? tip : await read(id), current, pin);
            }
            await checkPrimary();
        } finally { network.close(); }
    });
}
