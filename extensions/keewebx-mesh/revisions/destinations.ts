import { check } from '@keewebx/crypto';
import type { MembershipCheckpoint } from '@keewebx/mesh';
import { membershipRecords } from '../membership/records';
import { browserMembership, type StorageDestination } from '../membership/registry';
import { deviceIdentity, type VaultState } from '../store';
import { destinations } from './local-save';
import { fileTransaction, type Guard } from './transaction';

export interface StorageTarget {
    readonly key: string;
    readonly checkpoint: MembershipCheckpoint;
    readonly selected?: StorageDestination;
}

// A device label is only a display preference. Show storage choices from
// this vault's configured members and the same selection as its queue report.
export async function storageTargets(db: IDBDatabase, fileId: string, vaultId: string, record: VaultState,
    current: Guard) {
    const targets = new Map<string, StorageTarget>();
    const configured = await fileTransaction<boolean>(db, fileId, 'readonly', current, ({ store, read, finish }) =>
        read(store.getKey(membershipRecords(fileId).head), key => finish(key !== undefined)));
    if (!configured) return targets;
    const { publicKey } = await deviceIdentity();
    const membership = await browserMembership(db, fileId, vaultId, publicKey, current).load();
    if (!membership) return targets;
    const { checkpoint, list } = membership;
    const grants = destinations(record, vaultId);
    for (const { deviceId: key, capabilities } of list.members) {
        if (!capabilities.includes('storage-only')) continue;
        const grant = grants.get(key);
        check(!grant || grant.membershipDigest === checkpoint.digest, 'stale destination');
        const selected = grant && { ...grant, ownerKey: publicKey, membershipDigest: checkpoint.digest };
        targets.set(key, { key, checkpoint, selected });
    }
    return targets;
}
