import { fileRecords } from 'storage/file-records';
import type { VaultState } from './store';

export const deviceKey = () => ['device-sync-key'];
export const vaultStateKey = (fileId: string) => ['device-sync', fileId];

// Legacy discovery lists convey no right to read or sync a copy.
export function discardLegacyVisibility(record: VaultState & { visibleTo?: unknown }) {
    delete record.visibleTo;
}

export const revisionQueueRecords = (fileId: string, vaultId: string) =>
    fileRecords(fileId, 'revisions', vaultId, 'queue');

export const storageReceipts = (fileId: string, vaultId: string) =>
    fileRecords(fileId, 'revisions', vaultId, 'stored');

export interface StorageGrant {
    key: string;
    scope: string;
    grantId: string;
    membershipDigest?: string;
}

// Revoke only this destination, atomically with the grant change. Snapshots
// and merge history belong to the vault and may still serve other peers.
export function clearUploads(store: IDBObjectStore, fileId: string, grant: StorageGrant) {
    store.delete(revisionQueueRecords(fileId, grant.scope).range(grant.key));
    store.delete(storageReceipts(fileId, grant.scope).range(grant.key));
}

export function revokeUploads(store: IDBObjectStore, fileId: string, record: VaultState, key?: string, scope?: string) {
    const matches = (peer: string, vault?: string) =>
        (key === undefined || key === peer) && (scope === undefined || scope === vault);
    // Drop any legacy queue under a live-sync grant, without ever treating
    // that grant as permission to send snapshots.
    for (const peer of record.peers) {
        if (peer.scope && peer.grantId && matches(peer.key, peer.scope)) {
            store.delete(revisionQueueRecords(fileId, peer.scope).range(peer.key));
        }
    }
    if (!record.storageGrants) return;
    record.storageGrants = record.storageGrants.filter(grant => {
        if (!matches(grant.key, grant.scope)) return true;
        clearUploads(store, fileId, grant);
        return false;
    });
    if (!record.storageGrants.length) delete record.storageGrants;
}
