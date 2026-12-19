import { networkStorage } from '../network/storage';
import { stagedHistory } from '../network/history';
import { fileTransaction } from '../revisions/transaction';
import { initialCopy, networkReplicas } from '../network/replicas';
import { recoverStagedParents } from '../network/repair';
import { encode, generateIdentity, hash, identity, nonce } from '@keewebx/crypto';
import { approveEnrollment, openNetwork, proveNetworkMember, vaultMembership } from '@keewebx/mesh';
import { browserIntroductions } from '../membership/introductions';
import { browserMembership } from '../membership/registry';
import { revisionGraph, revisionNode, signRevision } from '@keewebx/sync/revision';
import { completeLocalHistory } from '@keewebx/sync/revision-history';
import { revisionQueue } from '@keewebx/sync/revision-queue';
import { revokeUploads, vaultStateKey } from '../records';
import type { QueuedRevision } from '@keewebx/sync/revision-queue';
import { fileRecords } from 'storage/file-records';
import { IoBrowserCache, type CacheCallback } from 'storage/io-browser-cache';
import { Logger } from 'util/logger';
import { browserRevisionQueue } from '../revisions/queue';
import { observeOutbox } from '../revisions/resume';
import { notifyReportCommit, watchReport } from '../revisions/report-changes';
import { pendingDestinations, savedReport } from '../revisions/report';
import { scheduleDestinationQueue, scheduleVaultQueue } from '../revisions/schedule';
import { completeBrowserHistory } from '../revisions/local-history';
import { browserSnapshots } from '../revisions/snapshots';
import { conflictCopies } from '../revisions/conflict-copies';
import { localUpload } from './local-upload';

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

async function open(cacheName = 'revision-tests') {
    const cache = new IoBrowserCache({
        cacheName, trackFileChanges: true, logger: new Logger('test', undefined, Logger.Level.Off)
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
        evict: (id: string, canEvict?: () => boolean) => complete(done => cache.evict(id, done, canEvict)),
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

// Independent browser stores. Only the device identities and the enrolled
// roster are provisioned here. Tests provide the remote snapshot responses.
async function networkGroup() {
    const [owner, local, first, second, third] = await Promise.all(Array.from({ length: 5 }, signer));
    const pin = { networkId: nonce(), adminKey: owner.publicKey };
    const adminDb = await open('network-admin');
    const admin = await openNetwork(pin, owner, networkStorage(adminDb.db, pin.networkId), allow, 'create');
    const proofs = await Promise.all([local, first, second, third].map(peer => proveNetworkMember(pin, peer, 2)));
    const { list: roster, digest } = await admin.changeMembers([...admin.roster.list.members, ...proofs]);
    async function replica(join = false) {
        const cache = await open('network-receiver');
        const store = networkStorage(cache.db, pin.networkId);
        const network = await openNetwork(pin, local, store, allow, join ? { roster, digest } : undefined);
        return { cache, network };
    }
    const { cache, network } = await replica(true);
    const sources = [first.publicKey, second.publicKey, third.publicKey];
    async function publish(bytes: ArrayBuffer) {
        const revision = await signRevision(owner, { vaultId: nonce(), parents: [], timestamp: 1 }, bytes);
        const share = await admin.publish(revision.vaultId, revision.revisionId);
        await network.receive(sources[0], digest, share);
        return { revision, share };
    }
    return { network, cache, admin, replica, digest, sources, publish };
}

export const revisionTest = {
    localUpload,
    completeBrowserHistory, notifyReportCommit, scheduleDestinationQueue,
    completeLocalHistory,
    vaultScope: (root: string) => hash(encode('vault', root).buffer),
    observeOutbox, watchReport, pendingDestinations, savedReport, scheduleVaultQueue, open, snapshot, signer, file, vault, allow, failure, nonce, hash, fileRecords, revokeUploads, vaultStateKey,
    networkStorage, fileTransaction, networkReplicas, initialCopy, stagedHistory, recoverStagedParents,
    openNetwork, proveNetworkMember, networkGroup,
    revisionGraph, revisionNode, revisionQueue, signRevision, vaultMembership, approveEnrollment, browserMembership, browserIntroductions, browserSnapshots
};

Object.assign(window, { revisionTest });
