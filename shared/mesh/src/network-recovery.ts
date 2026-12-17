import { check, isDigest, nonce, verify, type Identity } from '@keewebx/crypto';
import { maxRosterChanges, type RosterCheckpoint } from './network-history';
import { verifyRoster, type NetworkRoster, type SignedRoster } from './network-roster';
import { fields, items, validEpoch, validSignature } from './validation';

// Only the administrator keeps this index. No member identities, vault IDs
// or discovery addresses are needed to recognize an old checkpoint.
export const maxCheckpoints = 1024;
export interface CheckpointIndex {
    readonly digests: readonly string[];
    readonly signature: string;
}

export interface RecoveryRequest extends RosterCheckpoint {
    readonly challenge: string;
}

export interface RecoveryReply {
    readonly list: SignedRoster;
    readonly signature: string;
}

function indexMessage({ list, digest }: NetworkRoster, digests: readonly string[]) {
    return new TextEncoder().encode(JSON.stringify([
        'kwx/network-checkpoints/1', list.networkId, list.adminKey, list.epoch, digest, digests
    ]));
}

async function readIndex(head: NetworkRoster, index: CheckpointIndex) {
    fields(index, ['digests', 'signature']);
    const digests = items(index.digests, maxCheckpoints);
    check(digests.length > 0 && digests.length < head.list.epoch && digests.every(isDigest) &&
        digests[digests.length - 1] === head.list.previousDigest && validSignature(index.signature), 'network checkpoints');
    await verify(head.list.adminKey, indexMessage(head, digests), index.signature);
    return digests;
}

export async function verifyIndex(head: NetworkRoster, saved: CheckpointIndex | undefined, expected: CheckpointIndex) {
    check(saved && saved.signature === expected.signature, 'network checkpoint readback');
    await readIndex(head, saved);
}

/** Extend only from the verified, committed head. Never import an index or
 * seed it with a digest supplied by the requester. An older installation
 * without an index starts at the first locally witnessed transition.
 */
export async function extendIndex(admin: Identity, head: NetworkRoster, index: CheckpointIndex | undefined,
    previous: readonly SignedRoster[], next: NetworkRoster) {
    check(admin.publicKey === head.list.adminKey, 'network administrator');
    // A damaged optional index must not prevent an administrator from
    // revoking a device. Drop its entire unverified prefix on the next
    // signed transition. Recovery itself always requires a valid index.
    const prior = index ? await readIndex(head, index).catch(() => []) : [];
    // The verified chain carries the digest of each superseded list in its successor.
    const links = [...previous.slice(1), next.list].map(item => item.previousDigest);
    check(links[0] === head.digest && links.every(isDigest), 'network checkpoints');
    const digests = Object.freeze([...prior, ...links].slice(-maxCheckpoints));
    const message = indexMessage(next, digests);
    const signature = await admin.sign(message.slice());
    await verify(admin.publicKey, message, signature);
    return Object.freeze({ digests, signature });
}

function transcript(head: NetworkRoster, recipient: string, { epoch, digest, challenge }: RecoveryRequest) {
    const { list } = head;
    const distance = list.epoch - epoch;
    check(validEpoch(epoch) && isDigest(digest) && isDigest(challenge) &&
        distance > maxRosterChanges && distance <= maxCheckpoints, 'network recovery range');
    const member = head.member(recipient);
    check(recipient !== list.adminKey && member && member.joined <= epoch, 'network admission changed');
    return new TextEncoder().encode(JSON.stringify([
        'kwx/network-recovery/1', list.networkId, list.adminKey, recipient,
        epoch, digest, challenge, list.epoch, head.digest
    ]));
}

/** The caller pins the authenticated recipient and checks the durable
 * generation again after signing and before dispatching the reply.
 */
export async function attestRecovery(admin: Identity, head: NetworkRoster, index: CheckpointIndex | undefined,
    recipient: string, request: RecoveryRequest, current: () => void): Promise<RecoveryReply> {
    check(admin.publicKey === head.list.adminKey && index, 'network recovery unavailable');
    const { epoch, digest } = request;
    const message = transcript(head, recipient, request);
    const digests = await readIndex(head, index);
    const offset = digests.length - (head.list.epoch - epoch);
    check(offset >= 0 && digests[offset] === digest, 'network history fork');
    current();
    const signature = await admin.sign(message.slice());
    await verify(head.list.adminKey, message, signature);
    return Object.freeze({ list: head.list, signature });
}

function continuity(anchor: NetworkRoster, head: NetworkRoster, recipient: string) {
    check(head.list.version >= anchor.list.version && head.member(recipient), 'network admission changed');
    // No previously unseen tenure may be backdated into the known prefix.
    // This also prevents reactivating a catalog entry under a different role.
    for (const member of head.list.members) {
        if (member.joined > anchor.list.epoch) continue;
        const prior = anchor.member(member.deviceId);
        check(prior && prior.joined === member.joined && prior.role === member.role &&
            prior.discoveryKey === member.discoveryKey, 'network admission changed');
    }
}

export function recoveryChallenge(anchor: NetworkRoster, recipient: string) {
    const request = Object.freeze({ epoch: anchor.list.epoch, digest: anchor.digest, challenge: nonce() });
    let used = false;
    return {
        request,
        async verifyReply({ list, signature }: RecoveryReply) {
            check(!used && validSignature(signature), 'network recovery reply');
            used = true;
            const head = await verifyRoster(anchor.list, list);
            await verify(anchor.list.adminKey, transcript(head, recipient, request), signature);
            continuity(anchor, head, recipient);
            return head;
        }
    };
}
