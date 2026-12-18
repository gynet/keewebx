import { check, hash, isDigest, nonce, verify, type Identity } from '@keewebx/crypto';
import { maxBytes } from '@keewebx/p2p/transport';
import { commonBases, maxParents, planBranches, type RevisionPlan } from './revision-branches';

export type { RevisionPlan } from './revision-branches';

export interface RevisionInput {
    /** Random shared identifier, independent of filenames and local database IDs. */
    readonly vaultId: string;
    readonly parents: readonly string[];
    /** Display only. Never used to select a head. */
    readonly timestamp: number;
}

export interface VaultRevision extends RevisionInput {
    readonly version: 1;
    readonly deviceId: string; // Author's raw P-256 public key
    readonly contentHash: string;
    readonly revisionId: string;
    readonly signature: string;
}

function parentsOf(value: readonly string[]) {
    check(Array.isArray(value) && value.length <= maxParents, 'revision parents');
    const parents = [...value];
    check(parents.every(isDigest) && new Set(parents).size === parents.length, 'revision parents');
    return parents;
}

// Canonical UTF-8 JSON tuple. The ID hashes the signed message, excluding the randomized signature.
function message({ vaultId, parents, timestamp, deviceId, contentHash }: Omit<VaultRevision, 'signature' | 'revisionId'>) {
    check(isDigest(vaultId) && isDigest(contentHash) && Number.isSafeInteger(timestamp) && timestamp >= 0 &&
        typeof deviceId === 'string' && /^04[0-9a-f]{128}$/.test(deviceId), 'revision fields');
    return new TextEncoder().encode(JSON.stringify(['kwx/revision/1', vaultId, parents, contentHash, deviceId, timestamp]));
}

function checkSize(bytes: ArrayBuffer) {
    check(bytes instanceof ArrayBuffer && bytes.byteLength > 0 && bytes.byteLength <= maxBytes, 'snapshot size');
}

export async function signRevision(author: Identity, { vaultId, parents, timestamp }: RevisionInput,
    bytes: ArrayBuffer): Promise<VaultRevision> {
    checkSize(bytes);
    const fields = {
        version: 1 as const, vaultId, parents: Object.freeze(parentsOf(parents).sort()),
        timestamp, deviceId: author.publicKey, contentHash: await hash(bytes)
    };
    const data = message(fields);
    return Object.freeze({ ...fields, revisionId: await hash(data.buffer), signature: await author.sign(data) });
}

/** Authenticate metadata only. The caller must independently authorize the author. */
export async function verifyRevision(vaultId: string, input: VaultRevision): Promise<VaultRevision> {
    const { version, timestamp, deviceId, contentHash, revisionId, signature } = input;
    check(version === 1 && input.vaultId === vaultId && isDigest(revisionId) &&
        typeof signature === 'string' && signature.length === 128, 'revision header');
    const parents = Object.freeze(parentsOf(input.parents));
    check(parents.every((id, i) => !i || id > parents[i - 1]), 'revision order');
    const revision = Object.freeze({ version, vaultId, parents, timestamp, deviceId, contentHash, revisionId, signature });
    const data = message(revision);
    check(await hash(data.buffer) === revisionId, 'revision id');
    await verify(deviceId, data, signature);
    return revision;
}

export type RevisionRelation = 'same' | 'ancestor' | 'descendant' | 'fork' | 'missing';

/** Rebuild from previously admitted metadata. Incomplete branches cannot hide complete heads. */
export async function revisionGraph(vaultId: string, revisions: readonly VaultRevision[], current?: () => void) {
    current?.();
    const records = new Map<string, VaultRevision>();
    const children = new Map<string, string[]>();
    for (const input of revisions) {
        const revision = await verifyRevision(vaultId, input);
        current?.();
        const { revisionId, parents } = revision;
        if (records.has(revisionId)) continue;
        records.set(revisionId, revision);
        for (const parent of parents) {
            const ids = children.get(parent) ?? [];
            ids.push(revisionId);
            children.set(parent, ids);
        }
    }
    const missing = [...children.keys()].filter(id => !records.has(id));
    const pending = new Set<string>();
    const queue = [...missing];
    while (queue.length) {
        for (const child of children.get(queue.pop()!) ?? []) {
            if (pending.has(child)) continue;
            pending.add(child);
            queue.push(child);
        }
    }
    const heads = [...records.keys()].filter(id =>
        !pending.has(id) && !children.get(id)?.some(child => !pending.has(child)));

    function ancestor(older: string, newer: string) {
        const seen = new Set<string>();
        const stack = [newer];
        while (stack.length) {
            const id = stack.pop()!;
            if (id === older) return true;
            if (seen.has(id)) continue;
            seen.add(id);
            stack.push(...records.get(id)!.parents);
        }
        return false;
    }

    return Object.freeze({
        revisions: Object.freeze([...records.values()]),
        heads: Object.freeze(heads.sort()),
        missing: Object.freeze(missing.sort()),
        pending: Object.freeze([...pending].sort()),
        /** Metadata only. The caller still verifies the pinned local version,
         * snapshot bytes, unlock credentials and edits before applying a plan.
         */
        plan(local: string): RevisionPlan {
            if (!records.has(local)) return { kind: 'review', reason: 'unknown-local' };
            if (missing.length) return { kind: 'wait', missing };
            if (heads.length === 1) {
                const target = heads[0];
                return target === local ? { kind: 'current' } : { kind: 'advance', target };
            }
            return planBranches(records, children, heads);
        },
        /** Two equally close bases are candidates for explicit comparison
         * only. Neither can be used as an automatic merge base. */
        pairedBases(): readonly [string, string] | undefined {
            if (missing.length || heads.length !== 2) return;
            const bases = commonBases(records, children, heads);
            if (bases.length !== 2) return;
            const [first, second] = bases.sort();
            return [first, second];
        },
        /** Only descendants of this exact saved revision can replace it.
         * Walk the shared paths once, regardless of the number of tips. */
        advanceTargets(local: string) {
            if (missing.length || heads.length > maxParents || !records.has(local) || heads.includes(local)) return [];
            const reachable = new Set([local]);
            for (const id of reachable) {
                for (const child of children.get(id) ?? []) reachable.add(child);
            }
            return heads.filter(id => reachable.has(id));
        },
        /** Explicit two-branch review only. The common ancestor of every
         * head can be older than the nearest base for the chosen pair. */
        mergeTargets(local: string) {
            if (missing.length || heads.length > maxParents || !heads.includes(local)) return [];
            return heads.flatMap(target => {
                if (target === local) return [];
                const plan = planBranches(records, children, [local, target]);
                return plan.kind === 'merge' ? [{ target, base: plan.base }] : [];
            });
        },
        compare(a: string, b: string): RevisionRelation {
            if (!records.has(a) || !records.has(b) || pending.has(a) || pending.has(b)) return 'missing';
            if (a === b) return 'same';
            if (ancestor(a, b)) return 'ancestor';
            if (ancestor(b, a)) return 'descendant';
            return 'fork';
        }
    });
}

export interface RevisionSnapshot {
    readonly revision: VaultRevision;
    readonly bytes: ArrayBuffer;
}

/** Trusted append-only storage. Keep metadata separate from the exact ciphertext.
 * Atomically insert once per (vaultId, revisionId), calling guard immediately before
 * commit. Resolve only after persistence. Existing records must never be replaced.
 */
export interface RevisionStore {
    putIfAbsent(snapshot: RevisionSnapshot, guard: () => void): Promise<void>;
    read(vaultId: string, revisionId: string): Promise<RevisionSnapshot | undefined>;
    list(vaultId: string): Promise<readonly VaultRevision[]>;
}

/** Check the signed metadata and raw bytes before returning a detached copy. */
export async function verifyRevisionSnapshot(vaultId: string, { revision, bytes }: RevisionSnapshot): Promise<RevisionSnapshot> {
    checkSize(bytes);
    const copy = bytes.slice(0);
    const verified = await verifyRevision(vaultId, revision);
    check(await hash(copy) === verified.contentHash, 'snapshot digest');
    return { revision: verified, bytes: copy };
}

export interface RevisionReceipt {
    readonly requestId: string;
    readonly revisionId: string;
    readonly signature: string;
}

function receiptMessage(requestId: string, { vaultId, revisionId, contentHash }: VaultRevision) {
    return new TextEncoder().encode(JSON.stringify(['kwx/stored/1', requestId, vaultId, revisionId, contentHash]));
}

/** Historical evidence for an already verified snapshot. Never use this to
 * complete a live upload, which requires its own fresh challenge below.
 */
export async function verifyStoredReceipt(nodeKey: string, revision: VaultRevision, receipt: RevisionReceipt) {
    const { requestId, revisionId, signature } = receipt;
    check(isDigest(requestId) && revisionId === revision.revisionId, 'unexpected receipt');
    await verify(nodeKey, receiptMessage(requestId, revision), signature);
}

/** One fresh challenge per attempt, bound to a pinned storage key and exact revision.
 * A receipt confirms storage only. It says nothing about decryptability or other peers.
 */
export function expectRevisionReceipt(nodeKey: string, revision: VaultRevision) {
    const requestId = nonce();
    const { revisionId } = revision;
    const data = receiptMessage(requestId, revision);
    let accepted = false;
    return {
        requestId,
        async accept(receipt: RevisionReceipt) {
            check(receipt.requestId === requestId && receipt.revisionId === revisionId, 'unexpected receipt');
            await verify(nodeKey, data, receipt.signature);
            if (accepted) return false;
            accepted = true;
            return true;
        }
    };
}

type RevisionAction = 'read' | 'write';

/** Return the current grant ID or undefined for denied access. Generate a fresh
 * nonce for every grant, including when restoring access to the same peer.
 */
export type RevisionAccess = (vaultId: string, peer: string, action: RevisionAction) => string | undefined;

/** Supply the peer key from the authenticated session. Only direct authors may publish.
 * Revocation blocks further access without invalidating previously admitted history.
 */
export function revisionNode(store: RevisionStore, signer: Identity, vaultId: string, grant: RevisionAccess) {
    check(isDigest(vaultId), 'vault id');

    function pinGrant(peer: string, action: RevisionAction) {
        const grantId = grant(vaultId, peer, action);
        check(isDigest(grantId), 'access denied');
        return () => check(grant(vaultId, peer, action) === grantId, 'access denied');
    }

    function pinWriteGrant(peer: string, requestId: string) {
        const current = pinGrant(peer, 'write');
        check(isDigest(requestId), 'request id');
        return current;
    }

    async function load(revisionId: string, current: () => void) {
        check(isDigest(revisionId), 'revision id');
        const snapshot = await store.read(vaultId, revisionId);
        current();
        if (snapshot === undefined) return undefined;
        const verified = await verifyRevisionSnapshot(vaultId, snapshot);
        check(verified.revision.revisionId === revisionId, 'wrong revision');
        return verified;
    }

    // Both upload and recovery sign only the independently verified, durable copy.
    async function confirmStored(requestId: string, revisionId: string, current: () => void) {
        const snapshot = await load(revisionId, current);
        current();
        if (snapshot === undefined) return undefined;
        const signature = await signer.sign(receiptMessage(requestId, snapshot.revision));
        current();
        return { requestId, revisionId, signature };
    }

    return {
        async put(peer: string, requestId: string, snapshot: RevisionSnapshot): Promise<RevisionReceipt> {
            const current = pinWriteGrant(peer, requestId);
            const verified = await verifyRevisionSnapshot(vaultId, snapshot);
            check(verified.revision.deviceId === peer, 'revision author');
            current();
            await store.putIfAbsent(verified, current);
            current();
            const receipt = await confirmStored(requestId, verified.revision.revisionId, current);
            current();
            check(receipt, 'missing revision');
            return receipt;
        },
        /** Recover a lost receipt using a fresh challenge from expectRevisionReceipt.
         * Only the author with a write grant may probe. Only absence returns undefined.
         */
        async stored(peer: string, requestId: string, revision: VaultRevision): Promise<RevisionReceipt | undefined> {
            const current = pinWriteGrant(peer, requestId);
            const verified = await verifyRevision(vaultId, revision);
            check(verified.deviceId === peer, 'revision author');
            current();
            return confirmStored(requestId, verified.revisionId, current);
        },
        async read(peer: string, revisionId: string) {
            const current = pinGrant(peer, 'read');
            const snapshot = await load(revisionId, current);
            current();
            check(snapshot, 'missing revision');
            return snapshot;
        },
        async history(peer: string) {
            const current = pinGrant(peer, 'read');
            const revisions = await store.list(vaultId);
            current();
            const graph = await revisionGraph(vaultId, revisions);
            current();
            return graph;
        }
    };
}
