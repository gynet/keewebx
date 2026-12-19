import { check, hash } from '@keewebx/crypto';
import { revisionGraph, type VaultRevision } from '@keewebx/sync/revision';
import type { StorageGrant } from '../records';
import { deviceIdentity, state, update } from '../store';
import { destinations, prepareRevisionWrite } from './local-save';
import { notifyReportCommit } from './report-changes';
import { parallelMerges, snapshotRecords } from './snapshots';
import { fileTransaction, sameBytes, type Guard, type Operation } from './transaction';

type Selection = { kind: 'advance'; target: string; contentHash: string }
    | { kind: 'merge'; target: string; base: string; confirmed?: string }
    | { kind: 'compare'; target: string; parallel: boolean; bases?: readonly [string, string] };
type IndexCheck = (operation: Pick<Operation<void>, 'store' | 'read'>) => void;

export type BranchReview = Readonly<Selection & {
    fileId: string;
    vaultId: string;
    local: string;
    opened: string;
    recheck: IndexCheck;
}>;

interface HistoryRead {
    revisions: VaultRevision[];
    head?: string;
    match?: string;
    primary?: ArrayBuffer;
}

// Read the primary and its explicit local head with the index. A matching
// timestamp or even identical bytes on another branch cannot select a head.
export async function inspectHistory(db: IDBDatabase, fileId: string, vaultId: string, current: Guard, opened?: string) {
    const snapshots = snapshotRecords(fileId, vaultId);
    const { headKey, matchKey, matchedTarget } = snapshots;
    const { revisions, head, match, primary } = await fileTransaction<HistoryRead>(db, fileId, 'readonly', current,
        ({ store, read, finish }) => {
            const head = store.get(headKey);
            const pair = store.get(matchKey);
            const primary = opened ? store.get(fileId) : undefined;
            snapshots.collect({ store, read, finish: revisions => finish({
                revisions, head: head.result, match: matchedTarget(head.result, pair.result), primary: primary?.result
            }) }, true);
        });
    const graph = await revisionGraph(vaultId, revisions, current);
    const index = new Map(graph.revisions.map(row => [row.revisionId, row]));
    const heads = graph.heads.map(id => index.get(id)!);
    // Keep a downloadable copy at each tip whose ancestry is incomplete.
    // Intermediate versions still count as pending but are not extra branches.
    const pendingTips = new Set(graph.pending);
    for (const id of graph.pending) {
        for (const parent of index.get(id)!.parents) pendingTips.delete(parent);
    }
    const waiting = Array.from(pendingTips, id => index.get(id)!);
    const local = head && opened && index.get(head)?.contentHash === opened &&
        primary instanceof ArrayBuffer && await hash(primary) === opened ? head : undefined;
    current();
    const choices = new Map<string, BranchReview>();
    const selections: Selection[] = [];
    const atTip = local !== undefined && graph.heads.includes(local);
    // A third branch can arrive after the user confirmed a pair. The next
    // saved version must keep both decisions, including an explicit merge.
    const matched = !!(local && match && graph.compare(local, match) === 'fork' &&
        parallelMerges(index.get(local)!, index.get(match)!));
    const twoTips = atTip && heads.length === 2 && !graph.missing.length;
    const parallel = twoTips && parallelMerges(heads[0], heads[1]);
    // A later edit can move either tip past the two independently merged
    // results. Only the nearest pair may be compared as candidate bases.
    const pair = twoTips ? graph.pairedBases() : undefined;
    const bases = pair && parallelMerges(index.get(pair[0])!, index.get(pair[1])!) ? pair : undefined;
    if (local && !atTip) {
        // Adopting an existing version clears the local comparison. Only
        // offer descendants that already include both confirmed results.
        const agreed = matched && match ? new Set(graph.advanceTargets(match)) : undefined;
        for (const target of graph.advanceTargets(local)) {
            if (agreed && !agreed.has(target)) continue;
            selections.push({ kind: 'advance', target, contentHash: index.get(target)!.contentHash });
        }
    } else if (parallel || bases) {
        const target = graph.heads.find(id => id !== local)!;
        if (!matched) {
            selections.push({ kind: 'compare', target, parallel, bases });
        }
    } else if (local) {
        for (const pair of graph.mergeTargets(local)) {
            selections.push({ kind: 'merge', ...pair, confirmed: matched ? match : undefined });
        }
    }
    if (local && opened && selections.length) {
        const pin = snapshots.pinIndex(graph.revisions);
        const recheck: IndexCheck = operation => {
            const { store, read } = operation;
            read(store.get(headKey), actual => check(actual === local, 'local version changed'));
            read(store.get(matchKey), pair => check(matchedTarget(local, pair) === match, 'matching version changed'));
            pin(operation);
        };
        for (const selection of selections) {
            choices.set(selection.target, { ...selection, local, fileId, vaultId, opened, recheck });
        }
    }
    // Multiple tips require a named choice unless one is the local head
    // and the only other tip is its merge or comparison partner.
    const singleAction = heads.length === 1 || (heads.length === 2 && atTip);
    const review = singleAction ? choices.values().next().value : undefined;
    return { versions: revisions.length, revisions: graph.revisions, heads, pending: graph.pending.length,
        waiting, vaultId, local, review, choices, matched };
}

// Invoked only after the core compared both complete databases and the
// user chose to carry both outcomes into the next edit. Do not install a
// file, replace a recovery copy, create a revision, or enqueue anything.
export function rememberMatchingMerges(db: IDBDatabase, review: BranchReview, prior: ArrayBuffer, current: Guard) {
    check(review.kind === 'compare' && review.parallel, 'not parallel merges');
    const { fileId, vaultId, local, target } = review;
    const { matchKey } = snapshotRecords(fileId, vaultId);
    return fileTransaction<void>(db, fileId, 'readwrite', current, operation => {
        const { store, read, finish } = operation;
        review.recheck(operation);
        read(store.get(fileId), actual => {
            check(sameBytes(actual, prior), 'changed on disk');
            store.put([local, target], matchKey);
            notifyReportCommit(store, fileId, 'history');
            finish(undefined);
        });
    });
}

type PreparedReview = BranchReview & { readonly targets: ReadonlyMap<string, StorageGrant> };

// A vault can be stopped while history remains expanded. Capture the
// selection when the dialog opens, then compare it in the write transaction.
export async function prepareBranchReview(review: BranchReview, current: Guard): Promise<PreparedReview> {
    current();
    const record = review.kind === 'merge' ? await state(review.fileId) : undefined;
    current();
    return { ...review, targets: destinations(record, review.vaultId) };
}

// A merge creates exactly one revision. Following a descendant
// reuses its existing snapshot and must never enqueue it for another pass.
export async function commitBranch(review: PreparedReview, prior: ArrayBuffer, bytes: ArrayBuffer, current: Guard) {
    current();
    check(review.kind !== 'compare', 'comparison cannot replace the file');
    const { fileId, vaultId, local, target, targets } = review;
    const expected = prior.slice(0), replacement = bytes.slice(0);
    check(await hash(expected) === review.opened, 'stale local version');
    if (review.kind === 'advance') check(await hash(replacement) === review.contentHash, 'wrong target version');
    const append = review.kind === 'merge' ? await prepareRevisionWrite({
        fileId, vaultId, current, author: deviceIdentity, targets, bytes: replacement,
        parents: review.confirmed ? [local, review.confirmed, target] : [local, target]
    }) : undefined;
    current();
    await update(fileId, (record, store, read) => {
        review.recheck({ store, read });
        if (append) append(record, { store, read });
        else {
            snapshotRecords(fileId, vaultId).setHead(store, target);
            notifyReportCommit(store, fileId, 'history');
        }
    }, expected, replacement, current, append && targets.size ? 'enqueue' : 'update');
}
