import { check } from '@keewebx/crypto';
import { shareKey, type PrivateNetwork, type ShareKey, type SharedVault } from '@keewebx/mesh';
import { verifyRevisionSnapshot, type RevisionSnapshot, type RevisionStore, type VaultRevision } from '@keewebx/sync/revision';
import { revisionFetcher } from '@keewebx/sync/revision-fetch';
import { fileTransaction, type CheckWrite, type Guard, type Operation } from '../revisions/transaction';
import { networkStorage, stagedKey } from './storage';

type Lease = ReturnType<PrivateNetwork['transfer']>;

/** Only look up the current visible keys. A retained copy of a withdrawn
 * share must never satisfy a new publication of the same vault. */
export function stagedShares(db: IDBDatabase, network: PrivateNetwork, current: Guard) {
    const { generation, shares, roster: { list: { networkId } } } = network;
    const control = networkStorage(db, networkId);
    const stored = new Set<string>();
    return fileTransaction<Set<string>>(db, control.anchor(), 'readonly', current, op =>
        control.admit(generation, op, () => {
            let pending = shares.length;
            if (!pending) return op.finish(stored);
            for (const share of shares) {
                const id = shareKey(share);
                op.read(op.store.getKey(stagedKey(networkId, id)), key => {
                    if (key !== undefined) stored.add(id);
                    if (!--pending) op.finish(stored);
                });
            }
        }));
}

// Only the owner's signed starting point is eligible here. Later commits need
// separate author and ancestry admission before they can enter the revision DAG.
export function checkInitial(share: SharedVault, revision: VaultRevision) {
    check(revision.vaultId === share.vaultId && revision.revisionId === share.initialRevisionId &&
        revision.deviceId === share.originalOwner && revision.parents.length === 0, 'wrong initial revision');
}

/** A recipient may have no local files. Keep the encrypted starting point
 * outside the file list until the user opens it with their own credentials. */
function staging(db: IDBDatabase, network: PrivateNetwork, lease: Lease, checkWrite?: CheckWrite) {
    const { share, guard } = lease;
    const { networkId, vaultId, initialRevisionId } = share;
    const control = networkStorage(db, networkId);
    const key = stagedKey(networkId, shareKey(share));

    function transaction<T>(mode: 'readonly' | 'readwrite', current: Guard, work: (op: Operation<T>) => void) {
        return fileTransaction<T>(db, control.anchor(), mode, current,
            op => control.admit(network.generation, op, () => work(op)));
    }

    async function read(id: string, revisionId: string) {
        check(id === vaultId && revisionId === initialRevisionId, 'wrong initial revision');
        const entry = await transaction<RevisionSnapshot | undefined>('readonly', guard, ({ store, read, finish }) =>
            read(store.get(key), finish));
        if (entry === undefined) return;
        const verified = await verifyRevisionSnapshot(vaultId, entry);
        checkInitial(share, verified.revision);
        guard();
        return verified;
    }

    return {
        read,
        async putIfAbsent(input, authorized) {
            const current = () => { guard(); authorized(); };
            current();
            const snapshot = await verifyRevisionSnapshot(vaultId, input);
            checkInitial(share, snapshot.revision);
            await transaction<void>('readwrite', current, ({ store, read, finish }) => {
                checkWrite?.({ store, read });
                read(store.getKey(key), existing => {
                    if (existing === undefined) store.add(snapshot, key);
                    finish();
                });
            });
        },
        async list(id) {
            const stored = await read(id, initialRevisionId);
            return stored ? [stored.revision] : [];
        }
    } satisfies RevisionStore;
}

export async function publishInitialCopy(db: IDBDatabase, network: PrivateNetwork, snapshot: RevisionSnapshot,
    current: Guard, checkWrite?: CheckWrite) {
    const verified = await verifyRevisionSnapshot(snapshot.revision.vaultId, snapshot);
    current();
    const { vaultId, revisionId, deviceId, parents } = verified.revision;
    check(deviceId === network.deviceId && !parents.length, 'initial copy owner');
    // If the tab closed between the two commits, only the identical
    // starting point may resume the existing publication.
    const existing = network.shares.find(share => share.vaultId === vaultId);
    check(!existing || (existing.originalOwner === deviceId && existing.initialRevisionId === revisionId),
        'vault already shared');
    const share = existing ?? await network.publish(vaultId, revisionId);
    await initialCopy(db, network, share, checkWrite).save(verified, current);
    return share;
}

export function initialCopy(db: IDBDatabase, network: PrivateNetwork, key: ShareKey, checkWrite?: CheckWrite) {
    const lease = network.transfer(key);
    const { share } = lease;
    const store = staging(db, network, lease, checkWrite);
    const read = () => store.read(share.vaultId, share.initialRevisionId);
    return {
        read,
        async save(snapshot: RevisionSnapshot, current: Guard) {
            await store.putIfAbsent(snapshot, current);
            current();
            check(await read(), 'missing initial revision');
            current();
        }
    };
}

type Request = (peer: string, share: SharedVault, rosterDigest: string,
    signal: AbortSignal) => Promise<RevisionSnapshot | undefined>;

/** One pool per network. The transport supplies authenticated endpoint keys
 * and must recheck the roster digest when resolving a connection. */
export function networkReplicas(db: IDBDatabase, network: PrivateNetwork, request: Request) {
    const active = new Map<string, ReturnType<typeof create>>();

    function create(lease: Lease) {
        const { share, signal, guard, grantId, digest } = lease;
        const store = staging(db, network, lease);
        const fetcher = revisionFetcher({
            vaultId: share.vaultId, signal, store,
            grant() { guard(); return grantId; },
            fetch(peer, revisionId) {
                lease.peer(peer, digest);
                check(revisionId === share.initialRevisionId, 'wrong initial revision');
                return request(peer, share, digest, signal);
            }
        });
        signal.addEventListener('abort', () => active.delete(shareKey(share)), { once: true });
        return {
            announce(peer: string, peerDigest: string, revision: VaultRevision) {
                lease.peer(peer, peerDigest);
                checkInitial(share, revision);
                return fetcher.announce(revision, peer);
            },
            read() { return store.read(share.vaultId, share.initialRevisionId); }
        };
    }

    return (key: ShareKey) => {
        const id = shareKey(key);
        const existing = active.get(id);
        if (existing) return existing;
        const replica = create(network.transfer(key));
        active.set(id, replica);
        return replica;
    };
}
