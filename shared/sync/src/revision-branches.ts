import type { VaultRevision } from './revision';

export const maxParents = 64;

export type RevisionPlan =
    | { readonly kind: 'current' }
    | { readonly kind: 'advance'; readonly target: string }
    | { readonly kind: 'merge'; readonly base: string; readonly parents: readonly string[] }
    | { readonly kind: 'wait'; readonly missing: readonly string[] }
    | { readonly kind: 'review'; readonly reason: 'unknown-local' | 'unrelated' | 'ambiguous-base' | 'too-many-heads' };

/** Called only on a complete graph of admitted revisions. An ancestor is a
 * best common ancestor if none of its direct children are common ancestors.
 * No ordering of timestamps, authors or signatures can break a tie.
 */
export function commonBases(records: ReadonlyMap<string, VaultRevision>,
    children: ReadonlyMap<string, readonly string[]>, heads: readonly string[]): string[] {
    function ancestors(head: string) {
        const seen = new Set<string>();
        const stack = [head];
        while (stack.length) {
            const id = stack.pop()!;
            if (seen.has(id)) continue;
            seen.add(id);
            stack.push(...records.get(id)!.parents);
        }
        return seen;
    }

    if (!heads.length) return [];
    const common = ancestors(heads[0]);
    for (const head of heads.slice(1)) {
        const branch = ancestors(head);
        for (const id of common) {
            if (!branch.has(id)) common.delete(id);
        }
        if (!common.size) return [];
    }

    return [...common].filter(id => !children.get(id)?.some(child => common.has(child)));
}

export function planBranches(records: ReadonlyMap<string, VaultRevision>,
    children: ReadonlyMap<string, readonly string[]>, heads: readonly string[]): RevisionPlan {
    if (heads.length > maxParents) return { kind: 'review', reason: 'too-many-heads' };
    const bases = commonBases(records, children, heads);
    if (!bases.length) return { kind: 'review', reason: 'unrelated' };
    if (bases.length > 1) return { kind: 'review', reason: 'ambiguous-base' };
    return { kind: 'merge', base: bases[0], parents: heads };
}
