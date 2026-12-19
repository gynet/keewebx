import type { StoreCopy } from '../../extensions/keewebx-mesh/tests/local-upload';
import type { OfflineEditor } from './queue-editor';

type Delivery = Pick<OfflineEditor, 'other' | 'target' | 'receiver'>;
type Reply = 'lookup' | 'write' | 'stored';
type BeforeReply = (stage: Reply, revisionId: string) => Promise<void>;

// The receiver can outlive the editor process and reopens its own database
// on each request. Only synthetic profiles get this callback.
export function localReceiver({ target, receiver }: Omit<Delivery, 'other'>, beforeReply?: BeforeReply) {
    const stats = { lookups: 0, payloads: 0, writes: 0 };
    const storeCopy: StoreCopy = async request => {
        // Count attempts even when the observer catches a rejected delivery.
        if (request.bytes) stats.payloads++;
        else stats.lookups++;
        if (request.revision.vaultId !== target.vaultId) throw Error('unexpected test vault');
        const receipt = await receiver.evaluate(async (reader, { target, request }) => {
            const { open, revisionNode } = window.revisionTest;
            const { id, vaultId, grantId } = target;
            const { requestId, revision, bytes } = request;
            const destination = await open('offline-copy');
            try {
                if (!(await destination.keys()).includes(id)) await destination.save(id);
                const received = destination.stores(id, vaultId).snapshots;
                const node = revisionNode(received, reader, vaultId, () => grantId);
                if (!bytes) return await node.stored(revision.deviceId, requestId, revision);
                return await node.put(revision.deviceId, requestId, { revision, bytes: Uint8Array.from(bytes).buffer });
            } finally {
                destination.db.close();
            }
        }, { target, request });
        if (request.bytes) stats.writes++;
        const stage = request.bytes ? 'write' : receipt ? 'stored' : 'lookup';
        await beforeReply?.(stage, request.revision.revisionId);
        return receipt;
    };
    return { storeCopy, stats };
}

export async function connectDelivery({ other, target, receiver }: Delivery, beforeReply?: BeforeReply) {
    const { storeCopy, stats } = localReceiver({ target, receiver }, beforeReply);
    await other.exposeFunction('storeFixtureCopy', storeCopy);

    // An interrupted request can outlive its source file. Observe the
    // outcome before trying to read any source-side report in that case.
    function submit(revisionId: string, mode: 'attempt' | 'replay' | 'interrupt') {
        return other.evaluate(async ({ target, revisionId, mode }) => {
            const { open, revisionQueue, savedReport, localUpload } = window.revisionTest;
            const { storeFixtureCopy } = window;
            if (!storeFixtureCopy) throw Error('missing test storage callback');
            const { id, vaultId, grantId, peer } = target;
            const source = await open('FilesCache');
            try {
                const { snapshots, queue } = source.stores(id, vaultId);
                const local = await snapshots.read(vaultId, revisionId);
                if (!local) throw Error('missing local edit');
                const outbox = revisionQueue(queue, snapshots, local.revision.deviceId, () => grantId);
                const row = (await outbox.pending(vaultId, peer)).find(task => task.revisionId === revisionId);
                if (!row) throw Error('missing queued edit');
                const interruption = Error('interrupted after commit');
                const upload = localUpload(peer, storeFixtureCopy, mode === 'interrupt' ? interruption : undefined);
                const confirmed = await outbox.retry(row, upload).catch(error => {
                    if (error !== interruption) throw error;
                    return false;
                });
                if (mode === 'attempt') return { confirmed };
                const proof = await queue.stored({ key: peer, scope: vaultId, grantId }, local.revision);
                const { queued } = await savedReport(source.db, id, vaultId);
                return { confirmed, proof, queued };
            } finally {
                source.db.close();
            }
        }, { target, revisionId, mode });
    }

    function readCopy(revisionId: string) {
        return receiver.evaluate(async (_, { target, revisionId }) => {
            const { open, revisionGraph } = window.revisionTest;
            const { id, vaultId } = target;
            const destination = await open('offline-copy');
            try {
                const received = destination.stores(id, vaultId).snapshots;
                const { heads, missing } = await revisionGraph(vaultId, await received.list(vaultId));
                const snapshot = await received.read(vaultId, revisionId);
                return { heads, missing, bytes: snapshot && [...new Uint8Array(snapshot.bytes)] };
            } finally {
                destination.db.close();
            }
        }, { target, revisionId });
    }

    async function replay(revisionId: string, interrupt = false) {
        const before = stats.writes;
        const result = await submit(revisionId, interrupt ? 'interrupt' : 'replay');
        const copy = await readCopy(revisionId);
        if (!copy.bytes) throw Error('missing copy');
        return { ...result, ...copy, writes: stats.writes - before };
    }
    return { replay, stats, readCopy, attempt: (revisionId: string) => submit(revisionId, 'attempt') };
}
