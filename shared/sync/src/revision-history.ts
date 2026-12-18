import { check, isDigest } from '@keewebx/crypto';
import { revisionGraph, verifyRevisionSnapshot, type RevisionStore, type VaultRevision } from './revision';

export interface HistoryRepairPlan {
    readonly required: readonly string[];
    readonly unavailable: readonly string[];
}

export interface LocalHistoryTarget extends RevisionStore {
    /** Return the entire index or fail if any payload is absent. Stores with
     * a separate payload index can check keys in the same read transaction. */
    listRequiringPayloads?(vaultId: string): Promise<readonly VaultRevision[]>;
}

type Ancestry = Pick<VaultRevision, 'revisionId' | 'parents'>;
type RepairTarget = {
    readonly pending: readonly string[];
    readonly missing: readonly string[];
    readonly revisions: readonly Ancestry[];
};

export function planRepair(target: RepairTarget, backup: readonly Ancestry[]): HistoryRepairPlan {
    const pending = new Set(target.pending);
    const seen = new Set<string>();
    const parents = new Map(backup.map(record => [record.revisionId, record.parents]));
    // A stored revision can bridge two gaps. Follow its parents to order
    // the repairs, but never schedule it for another insert.
    for (const record of target.revisions) {
        if (pending.has(record.revisionId)) parents.set(record.revisionId, record.parents);
        else seen.add(record.revisionId);
    }
    const required: string[] = [];
    const unavailable: string[] = [];
    const stack = target.missing.map(id => ({ id, expanded: false }));
    while (stack.length) {
        const { id, expanded } = stack.pop()!;
        if (expanded) {
            required.push(id);
            continue;
        }
        if (seen.has(id)) continue;
        seen.add(id);
        const ancestors = parents.get(id);
        if (!ancestors) {
            unavailable.push(id);
            continue;
        }
        // Postorder lets a restart resume from complete ancestors.
        if (!pending.has(id)) stack.push({ id, expanded: true });
        for (const parent of ancestors) stack.push({ id: parent, expanded: false });
    }
    return { required, unavailable: unavailable.sort() };
}

/** Include independent branches as well as gaps in the target. The
 * ancestor walk can pass through pending local records without copying
 * them again. Both inputs are verified metadata for one vault. */
export function planCompletion(target: RepairTarget, source: readonly Ancestry[]): HistoryRepairPlan {
    const known = new Set(target.revisions.map(row => row.revisionId));
    const absent = source.map(row => row.revisionId).filter(id => !known.has(id)).sort();
    return planRepair({ ...target, missing: [...absent, ...target.missing] }, source);
}

/** Reconcile immutable history in two local stores, in one direction. Only
 * the target receives records. Neither store's current file is replaced.
 * A restart re-plans from committed metadata, including incomplete branches.
 */
export async function completeLocalHistory(vaultId: string, target: LocalHistoryTarget,
    source: Pick<RevisionStore, 'list' | 'read'>, current: () => void) {
    check(isDigest(vaultId), 'vault id');
    current();
    const graph = (rows: readonly VaultRevision[]) => revisionGraph(vaultId, rows, current);
    async function read(store: Pick<RevisionStore, 'read'>, id: string) {
        const snapshot = await store.read(vaultId, id);
        current();
        if (!snapshot) return;
        const verified = await verifyRevisionSnapshot(vaultId, snapshot);
        current();
        check(verified.revision.revisionId === id, 'wrong revision');
        return verified;
    }

    // Check before inserting descendants and again before reporting success.
    // A surviving metadata row alone does not make a version available.
    async function localGraph() {
        if (target.listRequiringPayloads) return graph(await target.listRequiringPayloads(vaultId));
        const local = await graph(await target.list(vaultId));
        for (const { revisionId } of local.revisions) {
            check(await read(target, revisionId), 'missing revision payload');
        }
        return local;
    }

    const [local, backup] = await Promise.all([localGraph(), source.list(vaultId).then(graph)]);
    const { required } = planCompletion(local, backup.revisions);
    const copied: string[] = [];
    for (const id of required) {
        current();
        // A concurrent tab may already have completed this part of the plan.
        if (await read(target, id)) continue;
        const version = await read(source, id);
        check(version, 'missing source revision');
        current();
        await target.putIfAbsent(version, current);
        current();
        check(await read(target, id), 'missing saved revision');
        copied.push(id);
    }
    // Even an empty plan may have raced a removal while listing the source.
    const { revisions, heads, pending, missing } = await localGraph();
    const retained = new Set(revisions.map(row => row.revisionId));
    const kept = (row: Ancestry) => retained.has(row.revisionId);
    check(local.revisions.every(kept) && backup.revisions.every(kept), 'incomplete local history');
    current();
    return { copied: Object.freeze(copied), heads, pending, missing };
}
