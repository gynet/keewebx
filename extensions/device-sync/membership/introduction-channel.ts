import { check, encode, hash } from '@keewebx/crypto';
import { readerPair, type Introduction, type MembershipCheckpoint } from '@keewebx/mesh';
import { runExchange } from '@keewebx/p2p';
import { browserIntroductions } from './introductions';
import { address, pin, type MemberLink } from './link';
import { browserMembership } from './registry';

function receipt({ digest, first, second, secret, signature }: Introduction) {
    return hash(encode('kwx/introduction-receipt/1', digest, first, second, secret, signature).buffer);
}

/** One half of an explicit introduction. Deliver the other half separately
 * over the second reader's pair. Neither needs to be online with the other.
 */
export async function deliverIntroduction(db: IDBDatabase, fileId: string, options: MemberLink,
    expected: MembershipCheckpoint, other: string) {
    const link = pin(options, 'introduce');
    const { vaultId, ownerKey, epoch, digest } = expected;
    const recipient = link.peer;
    check(link.identity.publicKey === ownerKey, 'introduction owner');
    const registry = browserMembership(db, fileId, vaultId, ownerKey, link.check);
    const roster = await registry.load();
    check(roster && roster.checkpoint.digest === digest && roster.checkpoint.epoch === epoch, 'stale membership');
    const contacts = browserIntroductions(db, fileId, roster, link.check);
    const ticket = await contacts.issue(link.identity, recipient, other);
    const expectedReceipt = await receipt(ticket);
    const channel = await address(link, { vaultId, ownerKey, recipient });
    const { current: beforeDispatch } = registry.policy(digest);
    await runExchange({ ...channel, beforeDispatch }, endpoint => {
        let pending = true;
        return {
            ready: () => endpoint.send(['introduce', other, digest, ticket.secret, ticket.signature]),
            async message(fields, bytes) {
                check(pending && !bytes && fields.length === 2 && fields[0] === 'introduced' &&
                    fields[1] === expectedReceipt, 'introduction receipt');
                pending = false;
                await endpoint.end();
            }
        };
    });
    await beforeDispatch();
}

/** The pinned owner can only introduce a reader already present in the
 * local list. Refresh the list on its own authenticated channel first.
 */
export async function receiveIntroduction(db: IDBDatabase, fileId: string, vaultId: string, options: MemberLink) {
    const link = pin(options, 'introduce');
    const { peer: ownerKey, identity: { publicKey: recipient } } = link;
    const registry = browserMembership(db, fileId, vaultId, ownerKey, link.check);
    const roster = await registry.load();
    check(roster, 'missing membership');
    roster.guard(recipient)('read');
    const channel = await address(link, { vaultId, ownerKey, recipient });
    const { current: beforeDispatch } = registry.policy(roster.checkpoint.digest);
    await runExchange({ ...channel, beforeDispatch }, endpoint => {
        const contacts = browserIntroductions(db, fileId, roster, endpoint.check);
        let installed = false;
        return {
            async message(fields, bytes) {
                const [kind, other, digest, secret, signature] = fields;
                if (installed) {
                    check(!bytes && fields.length === 1 && kind === 'end', 'introduction end');
                    return endpoint.finish();
                }
                check(!bytes && fields.length === 5 && kind === 'introduce', 'introduction frame');
                const [first, second] = readerPair(roster, recipient, other);
                const ticket = { digest, first, second, secret, signature };
                await contacts.install(recipient, other, ticket);
                installed = true;
                await endpoint.send(['introduced', await receipt(ticket)]);
            }
        };
    });
    await beforeDispatch();
}
