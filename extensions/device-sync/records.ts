import { fileRecords } from 'storage/file-records';
import type { Peer, VaultState } from './store';

export const vaultStateKey = (fileId: string) => ['device-sync', fileId];

// Legacy discovery lists convey no right to read or sync a copy.
export function discardLegacyVisibility(record: VaultState & { visibleTo?: unknown }) {
    delete record.visibleTo;
}

export const revisionQueueRecords = (fileId: string, vaultId: string) =>
    fileRecords(fileId, 'revisions', vaultId, 'queue');

// Revoke only this destination, atomically with the grant change. Snapshots
// and merge history belong to the vault and may still serve other peers.
export function clearUploads(store: IDBObjectStore, fileId: string, peer: Peer) {
    if (peer.scope && peer.grantId) {
        store.delete(revisionQueueRecords(fileId, peer.scope).range(peer.key));
    }
}
