import type { RevisionReceipt, VaultRevision } from '@keewebx/sync/revision';
import type { RevisionUpload } from '@keewebx/sync/revision-queue';

interface CopyRequest {
    requestId: string;
    revision: VaultRevision;
    bytes?: number[];
}

export type StoreCopy = (request: CopyRequest) => Promise<RevisionReceipt | undefined>;

declare global {
    interface Window {
        storeFixtureCopy?: StoreCopy;
    }
}

// Query the receiver first. Interruptions happen only after a successful
// write, before the local queue can commit the corresponding receipt.
export function localUpload(peer: string, store: StoreCopy, interrupt?: Error): RevisionUpload {
    return {
        peer,
        async publish(requestId, { revision, bytes }, guard, beforePayload) {
            const stored = await store({ requestId, revision });
            if (stored) return stored;
            await beforePayload();
            guard();
            const receipt = await store({ requestId, revision, bytes: [...new Uint8Array(bytes)] });
            if (!receipt) throw Error('missing receipt');
            if (interrupt) throw interrupt;
            return receipt;
        }
    };
}
