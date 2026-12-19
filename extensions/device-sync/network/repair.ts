import { check } from '@keewebx/crypto';
import type { PrivateNetwork, SharedVault } from '@keewebx/mesh';
import { withVaultLock } from '../revisions/schedule';
import { browserSnapshots, localVersionGraph, snapshotRecords } from '../revisions/snapshots';
import { initialCopy } from './replicas';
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

/** Repair only a parent explicitly referenced by an existing local child.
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
                if (!graph.missing.includes(share.initialRevisionId)) continue;
                const snapshot = await initialCopy(db, network, share).read();
                guard();
                if (!snapshot) continue;
                const pin = snapshotRecords(fileId, vaultId).pinIndex(graph.revisions);
                const target = browserSnapshots(db, fileId, vaultId, guard, (op, proceed) =>
                    storage.admit(generation, op, () => {
                        if (op.store.transaction.mode === 'readwrite') pin(op);
                        proceed();
                    }));
                await target.putIfAbsent(snapshot, guard);
                check(await target.read(vaultId, share.initialRevisionId), 'missing saved parent');
                graph = await localVersionGraph(db, fileId, vaultId, guard);
                check(!graph.missing.includes(share.initialRevisionId), 'incomplete parent repair');
                repaired++;
            }
            guard();
            unresolved += graph.missing.length;
        });
    }
    return { repaired, unresolved };
}
