import { check } from '@keewebx/crypto';
import type { PrivateNetwork, SharedVault } from '@keewebx/mesh';
import type { VaultRevision } from '@keewebx/sync/revision';
import { planRepair } from '@keewebx/sync/revision-history';
import { withVaultLock } from '../revisions/schedule';
import { browserSnapshots, localVersionGraph, sameRevision, snapshotRecords } from '../revisions/snapshots';
import { initialCopy } from './replicas';
import { stagedHistory } from './history';
import { existingRegistry } from './registry';
import { networkStorage } from './storage';

export interface OpenHistory {
    readonly fileId: string;
    readonly vaultId: string;
    current(): void;
}

/** Retry locally when a file was closed or busy during the exchange. */
export async function recoverStagedParents(db: IDBDatabase, history: OpenHistory, signal: AbortSignal) {
    const current = () => {
        signal.throwIfAborted();
        history.current();
    };
    const network = await existingRegistry(db, current);
    if (!network) return;
    try { return await repairParents(db, network, [history], signal, current); }
    finally { network.close(); }
}

/** Repair only ancestors referenced by existing local children.
 * The host supplies open files. The network cannot name files, create a new
 * branch, replace the primary file or advance the selected local version. */
export async function repairParents(db: IDBDatabase, network: PrivateNetwork, histories: readonly OpenHistory[],
    signal: AbortSignal, current: () => void) {
    const { generation, roster: { list: { networkId } } } = network;
    const storage = networkStorage(db, networkId);
    const byVault = new Map<string, SharedVault[]>();
    for (const share of network.shares) {
        const items = byVault.get(share.vaultId) ?? [];
        items.push(share);
        byVault.set(share.vaultId, items);
    }
    let repaired = 0, unresolved = 0;
    for (const history of histories) {
        const { fileId, vaultId } = history;
        const candidates = byVault.get(vaultId);
        if (!candidates) continue;
        function guard() {
            current();
            history.current();
            check(!signal.aborted && generation === network.generation, 'network changed');
        }
        await withVaultLock(db.name, fileId, vaultId, signal, async () => {
            guard();
            let graph = await localVersionGraph(db, fileId, vaultId, guard);
            for (const share of candidates) {
                if (!graph.missing.length) break;
                const source = stagedHistory(db, network, share);
                const root = { revisionId: share.initialRevisionId, parents: [] };
                const rows = graph.missing.every(id => id === root.revisionId) ? [] : await source.list();
                const { required } = planRepair(graph, [root, ...rows]);
                if (!required.length) continue;
                const records = snapshotRecords(fileId, vaultId);
                const children = new Map<string, VaultRevision>();
                const remember = (row: VaultRevision) => {
                    for (const parent of row.parents) children.set(parent, row);
                };
                graph.revisions.forEach(remember);
                // Downloads are staged parent first. Import in reverse so an
                // interrupted import never exposes an unrelated temporary head.
                for (const id of [...required].reverse()) {
                    const snapshot = id === root.revisionId
                        ? await initialCopy(db, network, share).read() : await source.read(id);
                    guard();
                    if (!snapshot) continue;
                    // A repair never selects a new head. Pin the immutable
                    // child that still needs this parent in the same write
                    // transaction, without rescanning unrelated branches.
                    const child = children.get(id);
                    check(child, 'unreferenced history parent');
                    const target = browserSnapshots(db, fileId, vaultId, guard, (op, proceed) =>
                        storage.admit(generation, op, () => {
                            if (op.store.transaction.mode === 'readwrite') {
                                op.read<VaultRevision | undefined>(op.store.get(records.metadata(child.revisionId)),
                                    row => check(row && sameRevision(row, child), 'history changed'));
                                op.read(op.store.getKey(records.payload(child.contentHash)),
                                    key => check(key !== undefined, 'missing child payload'));
                            }
                            proceed();
                        }));
                    await target.putIfAbsent(snapshot, guard);
                    const saved = await target.read(vaultId, id);
                    check(saved, 'missing saved parent');
                    remember(saved.revision);
                    repaired++;
                }
                graph = await localVersionGraph(db, fileId, vaultId, guard);
            }
            guard();
            unresolved += graph.missing.length;
        });
    }
    return { repaired, unresolved };
}
