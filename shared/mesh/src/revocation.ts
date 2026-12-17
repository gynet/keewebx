import { check, isDigest, verify, type Identity } from '@keewebx/crypto';
import { vaultMembership, type VerifiedMembership } from './membership';

/** A private notification to one former member. Never send the replacement
 * roster, a list of other devices or their roles to a removed device.
 */
export interface Revocation {
    readonly vaultId: string;
    readonly ownerKey: string;
    readonly deviceId: string;
    readonly epoch: number;
    readonly signature: string;
}

function message({ vaultId, ownerKey, deviceId, epoch }: Omit<Revocation, 'signature'>) {
    const validKey = (key: string) => typeof key === 'string' && /^04[0-9a-f]{128}$/.test(key);
    check(isDigest(vaultId) && validKey(ownerKey) && validKey(deviceId) && ownerKey !== deviceId &&
        Number.isSafeInteger(epoch) && epoch > 1, 'revocation fields');
    return new TextEncoder().encode(JSON.stringify(['kwx/member-removed/1', vaultId, ownerKey, deviceId, epoch]));
}

export async function verifyRevocation(vaultId: string, ownerKey: string, deviceId: string, notice: Revocation) {
    const { epoch, signature } = notice;
    check(notice.vaultId === vaultId && notice.ownerKey === ownerKey && notice.deviceId === deviceId &&
        typeof signature === 'string' && /^[0-9a-f]{128}$/.test(signature), 'revocation target');
    const pinned = Object.freeze({ vaultId, ownerKey, deviceId, epoch, signature });
    await verify(ownerKey, message(pinned), signature);
    return pinned;
}

/** The caller must persist the new list and pending notice atomically against
 * the original checkpoint before using either. Epochs are local to this vault.
 */
export async function removeMember(owner: Identity, current: VerifiedMembership, deviceId: string) {
    const { vaultId, ownerKey } = current.checkpoint;
    check(owner.publicKey === ownerKey && deviceId !== ownerKey, 'revocation owner');
    const manage = current.guard(ownerKey);
    manage('manage');
    const retained = current.list.members.filter(member => member.deviceId !== deviceId);
    check(retained.length < current.list.members.length, 'unknown member');
    const issuer = vaultMembership(vaultId, ownerKey, current.checkpoint);
    const next = await issuer.issue(owner, retained);
    manage('manage');
    const fields = { vaultId, ownerKey, deviceId, epoch: next.checkpoint.epoch };
    const signature = await owner.sign(message(fields));
    const notice = await verifyRevocation(vaultId, ownerKey, deviceId, { ...fields, signature });
    manage('manage');
    return { next, notice };
}
