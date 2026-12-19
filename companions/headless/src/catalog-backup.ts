import { isDigest, type Identity } from '@keewebx/crypto';
import type { Pair } from '@keewebx/p2p/pairing';
import { maxBytes } from '@keewebx/p2p/transport';
import { ownerTag, type Offer } from '@keewebx/sync/catalog';
import { revisionGraph, signRevision } from '@keewebx/sync/revision';
import { StorageError } from './errors';
import type { HeadlessStore } from './store';

// A catalog transfer carries an encrypted copy without the sender's revision
// graph. Record a local observation under the paired owner's opaque offer ID.
export async function saveCatalogCopy(store: HeadlessStore, local: Identity, peer: Pair, offer: Offer,
    bytes: ArrayBuffer, current: () => void): Promise<'saved' | 'unchanged'> {
    current();
    if (!isDigest(offer.id) || !bytes.byteLength || bytes.byteLength > maxBytes) {
        throw new StorageError('invalid-snapshot');
    }
    const copy = bytes.slice(0);
    const vaultId = await ownerTag(peer, offer.id);
    current();
    const graph = await revisionGraph(vaultId, await store.list(vaultId), current);
    if (graph.missing.length) throw new StorageError('incomplete');
    if (graph.revisions.some(record => record.deviceId !== local.publicKey)) throw new StorageError('access-denied');
    if (graph.heads.length > 1 || graph.revisions.some(record => record.parents.length > 1)) {
        throw new StorageError('ambiguous');
    }

    async function matches(revisionId: string) {
        const stored = await store.read(vaultId, revisionId);
        current();
        if (!stored) throw new StorageError('integrity');
        return Buffer.from(stored.bytes).equals(Buffer.from(copy));
    }

    const [head] = graph.heads;
    if (head && await matches(head)) return 'unchanged';
    const revision = await signRevision(local, { vaultId, parents: graph.heads, timestamp: Date.now() }, copy);
    current();
    await store.putIfAbsent({ revision, bytes: copy }, current);
    current();
    if (!await matches(revision.revisionId)) throw new StorageError('integrity');
    return 'saved';
}
