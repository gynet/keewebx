import { receiveRevisions, type RevisionLink } from '@keewebx/sync/revision-transfer';
import type { StoreLocation } from './files';
import { openReceiverStore } from './store';

/** Own one store handle for the lifetime of a single incoming batch. */
export async function receiveHeadlessRevisions(location: StoreLocation, link: RevisionLink): Promise<void> {
    const store = openReceiverStore(location);
    try {
        await receiveRevisions(link, store);
    } finally {
        store.close();
    }
}
