import { check, isDigest } from '@keewebx/crypto';
import { verifyRevision, type VaultRevision } from './revision';
import { maxParents } from './revision-branches';

// V1 uses at most 486 ASCII bytes outside the parents array (including a
// 16-digit timestamp). The array takes 64 quoted digests, 63 commas and [].
const maxMetadataBytes = 4775;
const encoder = new TextEncoder();
// Keep a leading BOM visible to JSON.parse so it cannot silently disappear.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Bound and detach the wire fields before canonicalization. */
function metadata(value: unknown) {
    check(Array.isArray(value) && value.length === 8, 'revision tuple');
    const [version, vaultId, parents, contentHash, deviceId, timestamp, revisionId, signature]: readonly unknown[] = value;
    check(version === 1 && isDigest(vaultId) && isDigest(contentHash) && isDigest(revisionId) &&
        typeof deviceId === 'string' && deviceId.length === 130 &&
        typeof signature === 'string' && signature.length === 128 &&
        typeof timestamp === 'number' && Number.isSafeInteger(timestamp) && timestamp >= 0, 'revision fields');
    check(Array.isArray(parents) && parents.length <= maxParents, 'revision parents');
    // Copy only validated indices, excluding array serialization hooks and holes.
    const ids: string[] = [];
    for (let i = 0; i < parents.length; i++) {
        const id: unknown = parents[i];
        check(isDigest(id), 'revision parents');
        ids.push(id);
    }
    return [version, vaultId, ids, contentHash, deviceId, timestamp, revisionId, signature] as const;
}

/** Encode previously verified metadata. The snapshot travels in a separate frame. */
export function encodeRevision(revision: VaultRevision): ArrayBuffer {
    const { version, vaultId, parents, contentHash, deviceId, timestamp, revisionId, signature } = revision;
    const tuple = metadata([version, vaultId, parents, contentHash, deviceId, timestamp, revisionId, signature]);
    const bytes = encoder.encode(JSON.stringify(tuple));
    check(bytes.byteLength <= maxMetadataBytes, 'revision metadata size');
    return bytes.buffer;
}

/** Authenticate metadata only. The caller still authorizes the signer and checks the snapshot. */
export async function decodeRevision(vaultId: string, bytes: ArrayBuffer): Promise<VaultRevision> {
    check(isDigest(vaultId), 'vault id');
    check(bytes instanceof ArrayBuffer && bytes.byteLength > 0 && bytes.byteLength <= maxMetadataBytes, 'revision metadata size');
    let text: string;
    let parsed: unknown;
    try {
        text = decoder.decode(bytes);
        parsed = JSON.parse(text);
    } catch {
        // Parser errors may quote untrusted frame contents.
        throw Error('revision metadata encoding');
    }
    const tuple = metadata(parsed);
    check(JSON.stringify(tuple) === text, 'non-canonical revision metadata');
    const [version, id, parents, contentHash, deviceId, timestamp, revisionId, signature] = tuple;
    return verifyRevision(vaultId, { version, vaultId: id, parents, contentHash, deviceId, timestamp, revisionId, signature });
}
