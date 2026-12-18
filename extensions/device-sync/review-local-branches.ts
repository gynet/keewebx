import { check } from '@keewebx/crypto';
import { createVaultSyncHost, reviewVaultMerge } from 'app/vault-sync-host';
import type { FieldConflict } from 'comp/app/vault-merge';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { ConflictSide } from 'ui-kit/conflict-choices';
import { clean, ownsVault, vaultAccess } from './host';
import { commitBranch, prepareBranchReview, rememberMatchingMerges, type BranchReview } from './revisions/branch-review';
import { withVaultLock } from './revisions/schedule';
import { browserSnapshots } from './revisions/snapshots';
import { fileTransaction, sameBytes } from './revisions/transaction';
import { runtime } from './runtime';
import { cacheDb } from './store';

type ReviewOutcome = {
    kind: BranchReview['kind'];
    conflicts: FieldConflict[];
    queued: boolean;
    save?: (choices: ConflictSide[]) => Promise<void>;
};

export async function reviewLocalBranches(model: AppModel, file: FileModel, review: BranchReview,
    signal: AbortSignal, onCommit: () => void): Promise<ReviewOutcome> {
    const { fileId, vaultId, opened, local, target } = review;
    const sync = runtime(model);
    const access = vaultAccess(model, fileId, () => {
        check(!signal.aborted && file.id === fileId && clean(model, file) && ownsVault(model, file) &&
            sync.config.enabled, 'review expired');
    });
    let prepared = await prepareBranchReview(review, access.current);
    const vault = createVaultSyncHost(model, file, {
        ...access,
        commit(prior, next, validate) {
            validate();
            onCommit();
            return commitBranch(prepared, prior, next.bytes, validate);
        }
    });
    const db = await cacheDb();
    const { assertCurrent } = vault;
    const snapshots = browserSnapshots(db, fileId, vaultId, assertCurrent);
    async function read(id: string) {
        const copy = await snapshots.read(vaultId, id);
        check(copy, 'missing branch');
        return { bytes: copy.bytes, head: copy.revision.contentHash };
    }
    async function recheck() {
        await fileTransaction<void>(db, fileId, 'readonly', assertCurrent, operation => {
            review.recheck(operation);
            operation.finish(undefined);
        });
    }

    // Never hold a vault lock while a person is reading or choosing fields.
    // Recheck the selected heads after waiting, then again in the write.
    const saved = await vault.getEncryptedSnapshot();
    check(saved.head === opened && sameBytes((await read(local)).bytes, saved.bytes), 'stale local version');
    const pending = await read(target);
    await recheck();
    function apply(result: () => Promise<ArrayBuffer>) {
        return withVaultLock(db.name, fileId, vaultId, signal, async () => {
            await recheck();
            await vault.applySnapshot(opened, await result());
        });
    }
    if (review.kind === 'advance') {
        await vault.verifySnapshot(pending.bytes);
        return { kind: 'advance', queued: false, conflicts: [], save: () => apply(async () => pending.bytes) };
    }
    let base: Awaited<ReturnType<typeof read>>;
    if (review.kind === 'compare') {
        // Concurrent decisions have two possible bases. Comparing without
        // either base can prove equality, but can never choose a winner.
        const comparison: ReviewOutcome = { kind: 'compare', queued: false, conflicts: [] };
        // Only direct parallel results may be remembered as a pair for a
        // future edit. Their descendants must go through a reviewed merge.
        if (review.parallel && await vault.equivalentSnapshots(saved.bytes, pending.bytes)) {
            comparison.save = () => withVaultLock(db.name, fileId, vaultId, signal, async () => {
                assertCurrent();
                onCommit();
                await rememberMatchingMerges(db, review, saved.bytes, assertCurrent);
            });
            return comparison;
        }
        if (!review.bases) return comparison;
        const [first, second] = review.bases;
        base = await read(first);
        const alternate = await read(second);
        if (!await vault.equivalentSnapshots(base.bytes, alternate.bytes)) return comparison;
        await recheck();
        prepared = await prepareBranchReview({ ...review, kind: 'merge', base: first }, assertCurrent);
    } else {
        // Keep the pinned comparison only if its other snapshot still reads
        // back correctly. The transaction rechecks the pair and full index.
        if (review.confirmed) await read(review.confirmed);
        base = await read(review.base);
    }

    const queued = prepared.targets.size > 0;
    const candidate = await vault.mergeSnapshots(opened, pending.bytes, base.bytes);
    if (candidate.kind !== 'review') {
        const bytes = candidate.kind === 'merged' ? candidate.bytes : saved.bytes;
        return { kind: 'merge', queued, conflicts: [], save: () => apply(async () => bytes) };
    }
    const plan = (choices: ConflictSide[]) => reviewVaultMerge(model, file, access, opened, choices, async () => {
        assertCurrent();
        return { base, pending };
    });
    const { conflicts } = await plan([]);
    check(conflicts.length, 'manual recovery');
    return { kind: 'merge', queued, conflicts, save: choices => apply(async () => (await plan(choices)).apply()) };
}
