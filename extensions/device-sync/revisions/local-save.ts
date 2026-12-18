import { check, hash, isDigest, nonce, type Identity } from '@keewebx/crypto';
import { signRevision } from '@keewebx/sync/revision';
import type { BeforeCacheWrite } from 'storage/io-browser-cache';
import { vaultStateKey, type StorageGrant } from '../records';
import type { VaultState } from '../store';
import { queueRows } from './queue-rows';
import { notifyReportCommit } from './report-changes';
import { browserSnapshots, localVersionGraph, parallelMerges, snapshotRecords } from './snapshots';
import { fileTransaction, requestReader, sameBytes, type Guard, type Operation } from './transaction';

interface LocalSave {
    db: IDBDatabase;
    fileId: string;
    vaultId: string;
    bytes: ArrayBuffer;
    opened: string | undefined;
    author(): Promise<Identity>;
    current: Guard;
    onEnqueued?(): void;
}

export function destinations(state: VaultState | undefined, vaultId: string) {
    const selected = new Map<string, StorageGrant>();
    for (const grant of state?.storageGrants ?? []) {
        if (grant.scope !== vaultId) continue;
        check(!selected.has(grant.key) && isDigest(grant.grantId), 'ambiguous queue destination');
        selected.set(grant.key, grant);
    }
    return selected;
}

// Imported files have no local head. Only a unique, complete version of
// the exact opened bytes can establish ancestry for the first edit.
async function importedParent(db: IDBDatabase, fileId: string, vaultId: string,
    prior: ArrayBuffer, contentHash: string, current: Guard) {
    const snapshots = snapshotRecords(fileId, vaultId);
    const match = await fileTransaction<boolean>(db, fileId, 'readonly', current, ({ store, read, finish }) => {
        read(store.get(snapshots.payload(contentHash)), bytes => finish(sameBytes(bytes, prior)));
    });
    if (!match) return;
    const { revisions, pending } = await localVersionGraph(db, fileId, vaultId, current);
    const candidates = revisions.filter(row => row.contentHash === contentHash);
    if (candidates.length !== 1 || pending.includes(candidates[0].revisionId)) return;
    return { id: candidates[0].revisionId, recheck: snapshots.pinIndex(revisions) };
}

type RevisionWrite = Pick<LocalSave, 'fileId' | 'vaultId' | 'current' | 'author' | 'bytes'> & {
    targets: ReadonlyMap<string, StorageGrant>;
    parents: readonly string[];
};

// Ordinary edits and explicit merges share one atomic snapshot, head and
// queue write. The caller stages the primary file in the same transaction.
export async function prepareRevisionWrite({ fileId, vaultId, current, author, targets, bytes, parents }: RevisionWrite) {
    current();
    const revision = await signRevision(await author(), { vaultId, parents, timestamp: Date.now() }, bytes);
    current();
    const snapshots = snapshotRecords(fileId, vaultId);
    const rows = queueRows(fileId, vaultId);
    const tasks = [...targets.values()].map(({ key: peer, grantId }) => {
        check(peer !== revision.deviceId, 'revision author');
        return rows.copy({ vaultId, peer, grantId, revisionId: revision.revisionId, entryId: nonce() });
    });
    return (record: VaultState | undefined, { store, read }: Pick<Operation<unknown>, 'store' | 'read'>) => {
        const selected = destinations(record, vaultId);
        check(selected.size === targets.size && [...targets].every(([key, expected]) => {
            const actual = selected.get(key);
            return actual?.grantId === expected.grantId && actual.membershipDigest === expected.membershipDigest;
        }), 'storage selection changed');
        snapshots.append({ store, read }, { bytes, revision }, existing => {
            check(!existing, 'revision already exists');
            snapshots.setHead(store, revision.revisionId);
            for (const task of tasks) store.add(task, rows.records.key(task.peer, task.revisionId));
            // Re-read after the primary put and all dependent writes.
            read(store.get(fileId), actual => check(sameBytes(actual, bytes), 'saved bytes changed'));
        });
    };
}

// Prepare outside IndexedDB. A local save may take place entirely offline.
// Never infer a parent from the newest timestamp or a different branch.
export async function prepareLocalRevision({ db, fileId, vaultId, bytes, opened, author, current, onEnqueued }: LocalSave):
    Promise<BeforeCacheWrite | undefined> {
    const snapshots = snapshotRecords(fileId, vaultId);
    const { headKey, matchKey, matchedTarget } = snapshots;
    const stateKey = vaultStateKey(fileId);
    type Baseline = { prior: ArrayBuffer; head?: string; match?: string; targets: Map<string, StorageGrant> };
    const baseline = await fileTransaction<Baseline | undefined>(db, fileId, 'readonly', current,
        ({ store, read, finish }) => {
            const state = store.get(stateKey);
            const head = store.get(headKey);
            read(store.get(matchKey), pair => {
                const targets = destinations(state.result, vaultId);
                const match = matchedTarget(head.result, pair);
                // A known opening baseline still protects a local-only save
                // after another tab stops the queue.
                if (!targets.size && !match && opened === undefined) return finish(undefined);
                read(store.get(fileId), prior => {
                    check(prior instanceof ArrayBuffer && prior.byteLength, 'not saved');
                    finish({ prior, head: head.result, match, targets });
                });
            });
        });
    if (!baseline) return;
    const { prior, head, match, targets } = baseline;
    const priorHash = await hash(prior);
    current();
    check(priorHash === opened, 'changed on disk');
    const unchanged = sameBytes(bytes, prior);
    // Stopping the outbox leaves a confirmed comparison for the next edit.
    // Ordinary local-only saves need no history reads or new versions.
    let track = targets.size > 0 || match !== undefined;
    const imported = track && head === undefined && !unchanged ?
        await importedParent(db, fileId, vaultId, prior, priorHash, current) : undefined;
    const parents: string[] = [];
    let recheck = imported?.recheck;
    if (track && head !== undefined) {
        const history = browserSnapshots(db, fileId, vaultId, current);
        const parent = await history.read(vaultId, head);
        check(parent, 'missing local revision');
        if (parent.revision.contentHash === opened) {
            parents.push(head);
            // Only a real edit joins the two verified outcomes.
            if (match && !unchanged) {
                const other = await history.read(vaultId, match);
                check(other && parallelMerges(parent.revision, other.revision), 'matching version changed');
                const graph = await localVersionGraph(db, fileId, vaultId, current);
                check(graph.compare(head, match) === 'fork', 'matching versions incomplete');
                recheck = snapshots.pinIndex(graph.revisions);
                parents.push(match);
            }
        } else if (!targets.size) track = false;
    } else if (imported) parents.push(imported.id);
    const append = !track || unchanged ? undefined : await prepareRevisionWrite({
        fileId, vaultId, current, author, targets, bytes, parents
    });

    return (store, abort) => {
        current();
        check(store.transaction.db === db, 'cache changed');
        const read = requestReader(current, abort);
        // These requests are queued before the primary put in this same
        // transaction. A later tab must not overwrite the previous winner.
        const saved = store.get(fileId);
        const latest = store.get(headKey);
        const pair = store.get(matchKey);
        recheck?.({ store, read });
        read(store.get(stateKey), record => {
            check(sameBytes(saved.result, prior) && latest.result === head, 'changed on disk');
            check(matchedTarget(head, pair.result) === match, 'matching version changed');
            if (!track) {
                check(!destinations(record, vaultId).size, 'storage selection changed');
            } else if (append) {
                append(record, { store, read });
                if (targets.size) {
                    notifyReportCommit(store, fileId, 'enqueue');
                    if (onEnqueued) store.transaction.addEventListener('complete', onEnqueued, { once: true });
                }
            }
        });
    };
}
