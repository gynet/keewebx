import { check, isDigest, nonce, verify, type Identity } from '@keewebx/crypto';
import { vaultMembership, type SignedMembership, type VerifiedMembership } from './membership';

export interface Enrollment {
    readonly list: SignedMembership;
    readonly digest: string;
    readonly signature: string;
}

// The owner attests to the current head for a single authenticated recipient.
// An archived list alone cannot bootstrap a new member at a later epoch.
function transcript(vaultId: string, ownerKey: string, deviceId: string, request: string, digest: string) {
    check(isDigest(request) && isDigest(digest), 'enrollment challenge');
    return new TextEncoder().encode(JSON.stringify([
        'kwx/membership-enroll/1', vaultId, ownerKey, deviceId, request, digest
    ]));
}

/** Call only on the owner's authenticated channel. Use the verified channel
 * identity as recipient, never an ID selected by an incoming message.
 */
export async function approveEnrollment(owner: Identity, membership: VerifiedMembership, recipient: string,
    request: string, current: () => void): Promise<Enrollment> {
    const { list, checkpoint: { ownerKey, vaultId, digest } } = membership;
    check(owner.publicKey === ownerKey && recipient !== ownerKey, 'enrollment owner');
    const manage = membership.guard(ownerKey);
    current();
    manage('manage');
    check(list.members.some(member => member.deviceId === recipient), 'unknown member');
    const data = transcript(vaultId, ownerKey, recipient, request, digest);
    const signature = await owner.sign(data.slice());
    await verify(ownerKey, data, signature);
    current();
    manage('manage');
    return Object.freeze({ list, digest, signature });
}

/** One in-memory challenge bound to this channel lifetime. Pin the local
 * identity, owner and vault independently of the reply. No prior lists or
 * historical device identifiers are needed by the joining device.
 */
export function beginEnrollment(vaultId: string, ownerKey: string, deviceId: string, current: () => void) {
    current();
    check(deviceId !== ownerKey, 'enrollment owner');
    const request = nonce();
    let consumed = false;
    return Object.freeze({
        request,
        async accept({ list, digest, signature }: Enrollment) {
            current();
            check(!consumed && isDigest(digest) && typeof signature === 'string', 'enrollment reply');
            const checkpoint = { vaultId, ownerKey, digest, epoch: list.epoch };
            const data = transcript(vaultId, ownerKey, deviceId, request, digest);
            await verify(ownerKey, data, signature);
            const verified = await vaultMembership(vaultId, ownerKey, checkpoint).accept(list);
            check(verified.checkpoint.digest === digest && verified.checkpoint.epoch === checkpoint.epoch, 'enrollment head');
            check(verified.list.members.some(member => member.deviceId === deviceId), 'unknown member');
            current();
            check(!consumed, 'enrollment reply');
            consumed = true;
            return verified;
        }
    });
}
