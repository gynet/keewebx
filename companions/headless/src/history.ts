import type { Database } from 'bun:sqlite';
import { isDigest } from '@keewebx/crypto';
import { revisionGraph, type VaultRevision } from '@keewebx/sync/revision';
import { StorageError } from './errors';
import { listMetadata, vaultKeys } from './sqlite';

export { planRepair, planCompletion, type HistoryRepairPlan } from '@keewebx/sync/revision-history';

export interface HistoryReport {
    readonly vaults: number;
    readonly forkedVaults: number;
    readonly heads: number;
    readonly pending: number;
    readonly missing: number;
}

export interface VaultHistory {
    readonly heads: readonly string[];
    readonly pending: readonly string[];
    readonly missing: readonly string[];
}

export interface CompletedHistory extends VaultHistory {
    readonly copied: readonly string[];
}

export interface RevisionIndex extends VaultHistory {
    readonly revisions: readonly Pick<VaultRevision, 'revisionId' | 'parents' | 'timestamp'>[];
}

export function vaultIds(db: Database): string[] {
    return vaultKeys(db).map(({ vaultId }) => {
        if (!vaultId || !isDigest(vaultId)) throw new StorageError('integrity');
        return vaultId;
    }).sort();
}

export async function vaultGraph(db: Database, vaultId: string) {
    const rows = listMetadata(db, vaultId);
    try {
        const revisions = rows.map(({ metadata, revisionId }) => {
            if (metadata === null || revisionId === null) throw new StorageError('integrity');
            const revision: VaultRevision = JSON.parse(metadata);
            if (revision.revisionId !== revisionId) throw new StorageError('integrity');
            return revision;
        });
        // The shared graph validates the records before classifying branches.
        return await revisionGraph(vaultId, revisions);
    } catch { throw new StorageError('integrity'); }
}

export async function vaultHistory(db: Database, vaultId: string): Promise<VaultHistory> {
    const { heads, pending, missing } = await vaultGraph(db, vaultId);
    return { heads, pending, missing };
}

export async function revisionIndex(db: Database, vaultId: string): Promise<RevisionIndex> {
    const { heads, pending, missing, revisions } = await vaultGraph(db, vaultId);
    // listMetadata orders by revision ID. Project only the fields needed to
    // choose a snapshot, including ancestors that are no longer branch tips.
    return {
        heads, pending, missing,
        revisions: revisions.map(({ revisionId, parents, timestamp }) => ({ revisionId, parents, timestamp }))
    };
}

// Process one vault at a time. Parent references only have meaning within that vault.
export async function summarizeHistory(db: Database): Promise<HistoryReport> {
    const vaults = vaultIds(db);
    let forkedVaults = 0, heads = 0, pending = 0, missing = 0;
    for (const vaultId of vaults) {
        const graph = await vaultHistory(db, vaultId);
        if (graph.heads.length > 1) forkedVaults++;
        heads += graph.heads.length;
        pending += graph.pending.length;
        missing += graph.missing.length;
    }
    return { vaults: vaults.length, forkedVaults, heads, pending, missing };
}
