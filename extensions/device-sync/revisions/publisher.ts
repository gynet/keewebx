import { check, isDigest } from '@keewebx/crypto';
import type { RevisionSnapshot, VaultRevision } from '@keewebx/sync/revision';
import { revisionPublisher } from '@keewebx/sync/revision-publisher';
import { revisionQueue } from '@keewebx/sync/revision-queue';
import { receiveRevisions, type RevisionLink } from '@keewebx/sync/revision-transfer';
import { browserMembership } from '../membership/registry';
import { browserRevisionQueue } from './queue';
import { scheduleDestinationQueue } from './schedule';
import { browserSnapshots } from './snapshots';
import type { Guard } from './transaction';

type BrowserLink = Omit<RevisionLink, 'grant' | 'membership'>;

// Capture the intended identity, route and remote endpoint before awaiting
// IndexedDB. The abort signal and optional TURN grant remain live.
function capture({ vaultId, peer: { key, secret }, identity, signal, network, transport }: BrowserLink): BrowserLink {
    return {
        vaultId, peer: { key, secret }, signal, transport,
        identity: { publicKey: identity.publicKey, sign: identity.sign.bind(identity) },
        network: { relays: [...network.relays], stun: [...network.stun], turn: network.turn }
    };
}

/** The host pins the unlocked file and approves a storage destination.
 * Stage is local only. Wake explicitly on reconnect or after a successful
 * save. Abort the link when the session ends, then reopen from disk.
 */
export async function browserRevisionPublisher(db: IDBDatabase, fileId: string, ownerKey: string,
    link: BrowserLink, current: Guard) {
    const pinned = capture(link);
    const { vaultId, peer: { key }, identity: { publicKey }, signal } = pinned;
    const registry = browserMembership(db, fileId, vaultId, ownerKey, current);
    const destination = await registry.selected(publicKey, key);
    check(destination && isDigest(destination.grantId), 'access denied');
    const { grantId, membershipDigest } = destination;
    const authorize = (id: string, peer: string) => {
        current();
        if (id === vaultId && key === peer && !signal.aborted) return grantId;
    };
    const guard = () => check(authorize(vaultId, key), 'access denied');
    const records = browserRevisionQueue(db, fileId, vaultId, guard, membershipDigest);
    const snapshots = browserSnapshots(db, fileId, vaultId, guard);
    const queue = revisionQueue(records, snapshots, publicKey, authorize);
    const membership = registry.policy(membershipDigest);
    const wake = scheduleDestinationQueue(db.name, fileId, vaultId, key, signal, attempt =>
        revisionPublisher({ ...pinned, grant: authorize, membership }, queue, undefined, attempt).wake);
    return {
        stage: (snapshot: RevisionSnapshot) => records.stage(destination, publicKey, snapshot, guard),
        wake,
        async pending() {
            const rows = await queue.pending(vaultId, key);
            guard();
            check(rows.every(row => row.grantId === grantId), 'stale grant');
            return rows.length;
        },
        stored: (revision: VaultRevision) => records.stored(destination, revision)
    };
}

/** A storage-only receiver accepts writes from the authenticated owner.
 * No list, read, apply, delete or third-party forwarding rights are implied.
 */
export async function receiveBrowserRevisions(db: IDBDatabase, fileId: string, ownerKey: string,
    link: BrowserLink, current: Guard) {
    const pinned = capture(link);
    const { vaultId, peer: { key }, identity: { publicKey }, signal } = pinned;
    check(key === ownerKey, 'access denied');
    const registry = browserMembership(db, fileId, vaultId, ownerKey, current);
    const verified = await registry.load();
    check(verified, 'missing membership');
    const source = verified.guard(key);
    const local = verified.guard(publicKey);
    const guard = () => {
        check(!signal.aborted, 'access denied');
        source('submit');
        local('storage-only');
    };
    const grant = (id: string, peer: string) => {
        guard();
        if (id === vaultId && peer === key) return verified.checkpoint.digest;
    };
    const snapshots = browserSnapshots(db, fileId, vaultId, guard, registry.admission(verified));
    const membership = registry.policy(verified.checkpoint.digest);
    await receiveRevisions({ ...pinned, grant, membership }, snapshots);
}
