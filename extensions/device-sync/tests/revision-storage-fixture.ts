import { generateIdentity, hash, identity, nonce } from '@keewebx/crypto';
import { approveEnrollment, vaultMembership } from '@keewebx/mesh';
import { browserIntroductions } from '../membership/introductions';
import { browserMembership } from '../membership/registry';
import { revisionGraph, revisionNode, signRevision } from '@keewebx/sync/revision';
import { revisionQueue } from '@keewebx/sync/revision-queue';
import { revokeUploads, vaultStateKey } from '../records';
import type { QueuedRevision } from '@keewebx/sync/revision-queue';
import { fileRecords } from 'storage/file-records';
import { IoBrowserCache, type CacheCallback } from 'storage/io-browser-cache';
import { Logger } from 'util/logger';
import { browserRevisionQueue } from '../revisions/queue';
import { browserSnapshots } from '../revisions/snapshots';
import { conflictCopies } from '../revisions/conflict-copies';

const file = 'synthetic-file';
const vault = 'a'.repeat(64);
const allow = () => {};
const signer = async () => identity(await generateIdentity());

async function snapshot(bytes = crypto.getRandomValues(new Uint8Array(64)).buffer, parents: string[] = []) {
    const revision = await signRevision(await signer(), { vaultId: vault, parents, timestamp: 1 }, bytes);
    return { revision, bytes };
}

function complete(start: (callback: CacheCallback) => void) {
    return new Promise<void>((resolve, reject) => start(error => error ? reject(error) : resolve()));
}

function request<T>(req: IDBRequest<T>) {
    return new Promise<T>((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function open() {
    const cache = new IoBrowserCache({
        cacheName: 'revision-tests', logger: new Logger('test', undefined, Logger.Level.Off)
    });
    await complete(done => cache.initDb(done));
    const db = cache.db;
    if (!db) throw Error('Missing IndexedDB connection');
    const read = () => db.transaction('files').objectStore('files');
    return {
        db,
        authorize(entries: Pick<QueuedRevision, 'peer' | 'vaultId' | 'grantId'>[], id = file) {
            const peers = entries.map(({ peer, vaultId, grantId }) => ({ key: peer, scope: vaultId, grantId }));
            return this.edit(store => store.put({ peers }, vaultStateKey(id)));
        },
        authorizeStorage(entries: Pick<QueuedRevision, 'peer' | 'vaultId' | 'grantId'>[], id = file) {
            const storageGrants = entries.map(({ peer, vaultId, grantId }) => ({ key: peer, scope: vaultId, grantId }));
            return this.edit(store => store.put({ peers: [], storageGrants }, vaultStateKey(id)));
        },
        save: (id = file) => complete(done => cache.save(id, new Uint8Array([1]).buffer, done)),
        remove: (id: string, hook?: (store: IDBObjectStore) => void) =>
            complete(done => cache.remove(id, done, undefined, hook)),
        stores: (id = file, vaultId = vault, current = allow, membershipDigest?: string) => ({
            copies: conflictCopies(db, id, vaultId, current),
            snapshots: browserSnapshots(db, id, vaultId, current),
            queue: browserRevisionQueue(db, id, vaultId, current, membershipDigest)
        }),
        keys: (range?: IDBKeyRange) => request(read().getAllKeys(range)),
        values: (range: IDBKeyRange): Promise<unknown[]> => request(read().getAll(range)),
        edit: (mutate: (store: IDBObjectStore) => void) => new Promise<void>((resolve, reject) => {
            const tx = db.transaction('files', 'readwrite');
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error ?? Error('Test write aborted'));
            mutate(tx.objectStore('files'));
        })
    };
}

async function failure(operation: Promise<unknown>) {
    try {
        await operation;
    } catch (error) {
        if (error instanceof DOMException) return error.name;
        if (error instanceof Error) return error.message;
        throw error;
    }
    throw Error('Expected the operation to fail');
}

export const revisionTest = {
    open, snapshot, signer, file, vault, allow, failure, nonce, hash, fileRecords, revokeUploads, vaultStateKey,
    revisionGraph, revisionNode, revisionQueue, signRevision, vaultMembership, approveEnrollment, browserMembership, browserIntroductions, browserSnapshots
};

Object.assign(window, { revisionTest });
