import { check, isDigest, nonce, verify, type Identity } from '@keewebx/crypto';
import type { VerifiedMembership } from './membership';

/** A confidential rendezvous for two named readers. Neither a pairing nor
 * authority to exchange data. The digest binds the vault, owner and epoch.
 */
export interface Introduction {
    readonly digest: string;
    readonly first: string;
    readonly second: string;
    readonly secret: string;
    readonly signature: string;
}

export function readerPair(membership: VerifiedMembership, local: string, peer: string) {
    const { ownerKey } = membership.checkpoint;
    check(local !== peer && local !== ownerKey && peer !== ownerKey, 'introduction target');
    membership.guard(local)('read');
    membership.guard(peer)('read');
    return local < peer ? [local, peer] as const : [peer, local] as const;
}

function message({ digest, first, second, secret }: Omit<Introduction, 'signature'>) {
    return new TextEncoder().encode(JSON.stringify(['kwx/introduction/1', digest, first, second, secret]));
}

/** Check both endpoints against an independently verified roster. Never
 * expose the rendezvous secret to a discovery service or a third reader.
 */
export async function verifyIntroduction(membership: VerifiedMembership, local: string, peer: string,
    input: Introduction): Promise<Introduction> {
    const [first, second] = readerPair(membership, local, peer);
    const { ownerKey, digest } = membership.checkpoint;
    const { secret, signature } = input;
    check(input.first === first && input.second === second && input.digest === digest && isDigest(secret) &&
        typeof signature === 'string' && /^[0-9a-f]{128}$/.test(signature), 'introduction fields');
    const ticket = Object.freeze({ digest, first, second, secret, signature });
    await verify(ownerKey, message(ticket), signature);
    readerPair(membership, local, peer);
    return ticket;
}

export async function introduce(owner: Identity, membership: VerifiedMembership, a: string, b: string) {
    const { digest, ownerKey } = membership.checkpoint;
    check(owner.publicKey === ownerKey, 'introduction owner');
    const manage = membership.guard(ownerKey);
    manage('manage');
    const [first, second] = readerPair(membership, a, b);
    const fields = { digest, first, second, secret: nonce() };
    const signature = await owner.sign(message(fields));
    const ticket = await verifyIntroduction(membership, a, b, { ...fields, signature });
    manage('manage');
    return ticket;
}
