import { watchReport } from '../revisions/report-changes';
import { Storage } from 'storage';
import { cacheDb, deviceIdentity, saved, state, stopGrants, update } from '../store';
import { hash, nonce } from '@keewebx/crypto';
import { signRevision } from '@keewebx/sync/revision';
import { openedLocalHash, registerLocalSaves, rememberLocalSave, requireCachedCopy, saveLocalFile } from 'hooks/local-save';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { BeforeCacheWrite } from 'storage/io-browser-cache';
import { commitBranch, inspectHistory, prepareBranchReview, rememberMatchingMerges } from '../revisions/branch-review';
import { prepareLocalRevision } from '../revisions/local-save';
import { browserSnapshots, snapshotRecords } from '../revisions/snapshots';
import { browserRevisionQueue } from '../revisions/queue';
import { fileTransaction } from '../revisions/transaction';

Storage.cache.init();

const file = 'synthetic-file';
const bytes = (value: number) => Uint8Array.of(value).buffer;
const first = (value?: ArrayBuffer) => value && new Uint8Array(value)[0];
function save(value: number) {
    return new Promise<void>((resolve, reject) => Storage.cache.save(file, null, bytes(value),
        error => error ? reject(error) : resolve()));
}
function replaceCachedCopy(expected: number | undefined, value: number) {
    const beforeWrite = requireCachedCopy(file, expected === undefined ? undefined : bytes(expected));
    return new Promise<void>((resolve, reject) => Storage.cache.save(file, null, bytes(value),
        error => error ? reject(error) : resolve(), undefined, beforeWrite));
}
function remove() {
    return new Promise<void>((resolve, reject) => Storage.cache.remove(file, null,
        error => error ? reject(error) : resolve()));
}
async function versions() {
    const { previous } = await state(file);
    return { current: first(await saved(file)), previous: first(previous) };
}

const vaultId = 'a'.repeat(64);
const targets = ['1', '2'].map(digit => '04' + digit.repeat(128));
const current = () => {};

async function configureQueue() {
    await update(file, record => {
        record.storageGrants = targets.map(key => ({ key, scope: vaultId, grantId: nonce() }));
    });
}

function stopQueue(id = file, scope = vaultId) {
    return update(id, (record, store) => stopGrants(store, id, record, scope));
}

// A restored version belongs to history only. It must not install a local
// head, replace the primary bytes, or stage deliveries on this device.
async function restoreRevision(value: number, timestamp: number, parents: string[] = []) {
    const data = bytes(value);
    const revision = await signRevision(await deviceIdentity(), { vaultId, timestamp, parents }, data);
    const snapshots = browserSnapshots(await cacheDb(), file, vaultId, current);
    await snapshots.putIfAbsent({ revision, bytes: data }, current);
    return revision.revisionId;
}

async function inspectBranch(value?: number, target?: string) {
    const opened = value === undefined ? undefined : await hash(bytes(value));
    const history = await inspectHistory(await cacheDb(), file, vaultId, current, opened);
    const review = target ? history.choices.get(target) : history.review;
    return review && prepareBranchReview(review, current);
}

async function inspectMergeState() {
    const { matchKey } = snapshotRecords(file, vaultId);
    const match = await fileTransaction<string[] | undefined>(await cacheDb(), file, 'readonly', current,
        ({ store, read, finish }) => read(store.get(matchKey), finish));
    return { match, versions: await versions(), queue: await inspectQueue() };
}

async function removeMatch() {
    const { matchKey } = snapshotRecords(file, vaultId);
    await fileTransaction<void>(await cacheDb(), file, 'readwrite', current,
        ({ store, read, finish }) => read(store.delete(matchKey), () => finish(undefined)));
}

// One synthetic open file, backed by the actual browser cache and local
// revision writer. Tests can intervene after preparation or inside the write.
async function editor(options: {
    unobserved?: boolean;
    pendingImport?: number;
    prepared?: () => Promise<void>;
    beforeWrite?: BeforeCacheWrite;
    target?: { id: string; vaultId: string };
} = {}) {
    const { id, vaultId: scope } = options.target ?? { id: file, vaultId };
    const model = {} as AppModel;
    const local = { id, db: {} } as FileModel;
    const db = await cacheDb();
    const dispose = options.unobserved ? () => {} : registerLocalSaves(model, {
        async prepare(_file, data, validSave) {
            const write = await prepareLocalRevision({
                db, vaultId: scope, fileId: id, bytes: data, opened: await openedLocalHash(model, local),
                author: deviceIdentity, current: validSave
            });
            await options.prepared?.();
            return (store, abort) => {
                write?.(store, abort);
                options.beforeWrite?.(store, abort);
            };
        }
    });
    if (options.pendingImport === undefined) rememberLocalSave(model, local, await saved(id));
    else rememberLocalSave(model, local, bytes(options.pendingImport), true);
    function commit(data: ArrayBuffer) {
        return new Promise<void>((resolve, reject) => saveLocalFile(model, local, id, data, () => true,
            error => error ? reject(error) : resolve()));
    }
    return { commit, dispose };
}

async function inspectQueue() {
    const db = await cacheDb();
    const snapshots = browserSnapshots(db, file, vaultId, current);
    const queue = browserRevisionQueue(db, file, vaultId, current);
    const { records } = snapshotRecords(file, vaultId);
    const counts = await fileTransaction<{ head?: string; payloads: number; tasks: number }>(
        db, file, 'readonly', current, ({ store, read, finish }) => {
            const head = store.get(records.key('local-head'));
            const payloads = store.count(records.range('payload'));
            read(store.count(records.range('queue')), tasks => {
                finish({ head: head.result, payloads: payloads.result, tasks });
            });
        });
    const history = [];
    for (const { revisionId, parents } of await snapshots.list(vaultId)) {
        const version = await snapshots.read(vaultId, revisionId);
        if (!version) throw Error('missing saved revision');
        history.push({ id: revisionId, parents, bytes: [...new Uint8Array(version.bytes)] });
    }
    const pending = await Promise.all(targets.map(async peer =>
        (await queue.list(vaultId, peer)).map(row => row.revisionId).sort()));
    return { bytes: [...new Uint8Array(await saved(file))], history, ...counts, pending };
}

export const revisionState = {
    file, bytes, save, replaceCachedCopy, remove, versions, cacheDb, state, update, watchReport,
    configureQueue, stopQueue, restoreRevision, editor, inspectQueue, inspectBranch, commitBranch,
    rememberMatchingMerges, inspectMergeState, removeMatch
};
Object.assign(window, { revisionState });
