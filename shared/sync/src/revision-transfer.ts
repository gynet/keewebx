import { check, isDigest } from '@keewebx/crypto';
import { ChannelInterrupted } from '@keewebx/p2p/transport';
import { backoffDelay, waitForRetry } from './retry';
import { revisionNode, type RevisionReceipt, type RevisionStore, type VaultRevision } from './revision';
import { decodeRevision, encodeRevision } from './revision-codec';
import { pinLink, runRevisionLink, type RevisionEndpoint, type RevisionLink } from './revision-link';
import type { revisionQueue, RevisionUpload } from './revision-queue';

export type { RevisionLink } from './revision-link';

interface Attempt {
    requestId: string;
    revisionId: string;
    bytes: ArrayBuffer;
    sent: boolean;
    guard(): void;
    beforePayload(): Promise<void>;
    resolve(receipt: RevisionReceipt): void;
    reject(error: unknown): void;
}

// Only one request may be in flight. The queue owns signature verification,
// freshness and the compare-and-delete of the durable row.
function publisher(endpoint: RevisionEndpoint, peer: string) {
    let pending: Attempt | undefined;
    let open = true;
    const upload: RevisionUpload = {
        get peer() { return open ? peer : undefined; },
        async publish(requestId, { revision, bytes }, guard, beforePayload) {
            check(!pending, 'busy');
            guard();
            const metadata = encodeRevision(revision);
            try {
                return await new Promise<RevisionReceipt>((resolve, reject) => {
                    pending = { requestId, revisionId: revision.revisionId, bytes, guard, beforePayload, sent: false, resolve, reject };
                    void endpoint.send(['offer', requestId], metadata, beforePayload).catch(reject);
                });
            } finally {
                pending = undefined;
            }
        }
    };
    return {
        upload,
        check() { pending?.guard(); },
        closed(error: unknown) { open = false; pending?.reject(error); },
        async message(fields: string[], bytes?: ArrayBuffer) {
            const [op, requestId, revisionId, signature] = fields;
            const attempt = pending;
            check(!bytes && attempt && requestId === attempt.requestId && revisionId === attempt.revisionId,
                'unexpected revision response');
            if (op === 'send') {
                check(fields.length === 3 && !attempt.sent, 'duplicate payload request');
                attempt.sent = true;
                await endpoint.send(['snapshot', requestId, revisionId], attempt.bytes, attempt.beforePayload);
            } else {
                check(op === 'stored' && fields.length === 4, 'unexpected receipt');
                attempt.resolve({ requestId, revisionId, signature });
            }
        }
    };
}

/** Flush the entries present at start, in order. No discovery for an empty
 * queue. A failed batch retains all unacknowledged work for the next session.
 * The result counts storage receipts, never unlocked vault confirmations.
 */
export async function uploadRevisions(link: RevisionLink, queue: ReturnType<typeof revisionQueue>) {
    const options = pinLink(link);
    const { vaultId, peer: { key }, grant, grantId, signal } = options;
    const entries = await queue.pending(vaultId, key);
    check(!signal.aborted && grant(vaultId, key) === grantId && entries.every(row => row.grantId === grantId), 'stale grant');
    if (!entries.length) return 0;
    let count = 0;
    await runRevisionLink(options, 'publish', endpoint => {
        const sender = publisher(endpoint, key);
        async function flush() {
            for (const entry of entries) {
                endpoint.check();
                if (await queue.retry(entry, sender.upload)) count++;
            }
            await endpoint.end();
        }
        return { ...sender, ready() { void flush().catch(endpoint.fail); } };
    });
    return count;
}

/** Accept uploads by the pinned author only. There is deliberately no remote
 * read, list, apply or delete operation on this write-only link.
 */
export async function receiveRevisions(link: RevisionLink, store: RevisionStore) {
    return receiveBatch(pinLink(link), store);
}

/** Keep one receiver available across publisher restarts. Each attempt owns
 * a fresh store and releases it before waiting. Only an interrupted channel
 * is retryable. An idle receiver has no user event to restart a finite cycle.
 */
export async function serveRevisionBatches(link: RevisionLink, open: () => RevisionStore & { close(): void },
    wait = waitForRetry) {
    const options = pinLink(link);
    const { signal } = options;
    let failures = 0;
    while (!signal.aborted) {
        const store = open();
        try {
            await receiveBatch(options, store);
            failures = 0;
        } catch (error) {
            if (!(error instanceof ChannelInterrupted)) throw error;
            failures++;
        } finally {
            store.close();
        }
        if (failures) await wait(backoffDelay(failures), signal);
    }
}

async function receiveBatch(options: ReturnType<typeof pinLink>, store: RevisionStore) {
    const { vaultId, identity, peer: { key }, grantId } = options;
    await runRevisionLink(options, 'store', endpoint => {
        const node = revisionNode(store, identity, vaultId, (id, peer, action) => {
            if (id !== vaultId || peer !== key || action !== 'write') return;
            endpoint.check();
            return grantId;
        });
        let pending: { requestId: string; revision: VaultRevision } | undefined;
        const reply = ({ requestId, revisionId, signature }: RevisionReceipt) =>
            endpoint.send(['stored', requestId, revisionId, signature]);
        return {
            async message(fields, bytes) {
                const [op, requestId, revisionId] = fields;
                if (op === 'end') {
                    check(fields.length === 1 && !bytes && !pending, 'unfinished upload');
                    return endpoint.finish();
                }
                check(bytes && isDigest(requestId), 'invalid transfer');
                if (op === 'offer') {
                    check(!pending && fields.length === 2, 'unexpected offer');
                    const revision = await decodeRevision(vaultId, bytes);
                    const receipt = await node.stored(key, requestId, revision);
                    if (receipt) return reply(receipt);
                    pending = { requestId, revision };
                    return endpoint.send(['send', requestId, revision.revisionId]);
                }
                check(op === 'snapshot' && fields.length === 3 && pending &&
                    pending.requestId === requestId && pending.revision.revisionId === revisionId, 'unexpected snapshot');
                const { revision } = pending;
                pending = undefined;
                await reply(await node.put(key, requestId, { revision, bytes }));
            }
        };
    });
}
