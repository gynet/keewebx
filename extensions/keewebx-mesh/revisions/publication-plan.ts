import type { VaultRevision } from '@keewebx/sync/revision';
import { planRepair } from '@keewebx/sync/revision-history';

type Version = Pick<VaultRevision, 'revisionId' | 'deviceId' | 'parents'>;

/** Follow only the selected branch of one vault. A merge includes both
 * parents, while unrelated tips and their authors have no bearing on it. */
export function planPublication(head: string, deviceId: string, revisions: readonly Version[]) {
    const { required, unavailable } = planRepair({ revisions: [], pending: [], missing: [head] }, revisions);
    if (unavailable.length || !required.length) return;

    const [root, ...descendants] = required;
    const order = new Map(required.map((id, index) => [id, index]));
    for (const row of revisions) {
        const position = order.get(row.revisionId);
        if (position === undefined) continue;
        if (row.deviceId !== deviceId) return;
        // The first version must be the only root. Every other version
        // must follow all its parents, including after a merge.
        if (!row.parents.length && row.revisionId !== root) return;
        if (row.parents.some(parent => (order.get(parent) ?? position) >= position)) return;
    }

    return {
        root,
        count: required.length,
        pending(stored: ReadonlySet<string>) {
            const needsInitial = !stored.has(root);
            const versions = descendants.filter(id => !stored.has(id));
            return { needsInitial, versions, remaining: versions.length + (needsInitial ? 1 : 0) };
        }
    };
}
