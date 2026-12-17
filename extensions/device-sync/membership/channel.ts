import { check } from '@keewebx/crypto';
import {
    offerMembership, requestMembership, vaultMembership, verifyMemberProof, type MemberCapability, type MembershipCheckpoint
} from '@keewebx/mesh';
import { runExchange } from '@keewebx/p2p';
import { address, pin, type Invitation, type MemberLink } from './link';
import { browserMembership } from './registry';

interface Approval {
    readonly expected: MembershipCheckpoint;
    readonly recipient: string;
    readonly capabilities: readonly MemberCapability[];
}

/** Grant exactly the locally selected roles to this paired device. A retry
 * against the current list is idempotent. Changing roles or restoring access
 * after revocation requires a new decision against the new checkpoint.
 */
export async function inviteMember(db: IDBDatabase, fileId: string, options: MemberLink, approval: Approval) {
    const link = pin(options, 'enroll');
    const expected = Object.freeze({ ...approval.expected });
    const { vaultId, ownerKey } = expected;
    const recipient = approval.recipient;
    check(link.identity.publicKey === ownerKey && link.peer === recipient, 'enrollment target');
    const capabilities = [...approval.capabilities].sort();
    const lookup = browserMembership(db, fileId, vaultId, ownerKey, link.check);
    await lookup.policy(expected.digest).current();
    const channel = await address(link, { vaultId, ownerKey, recipient });
    let digest = expected.digest;
    const beforeDispatch = () => lookup.policy(digest).current();
    await runExchange({ ...channel, beforeDispatch }, endpoint => {
        const registry = browserMembership(db, fileId, vaultId, ownerKey, endpoint.check);
        return offerMembership(endpoint, async (request, proof) => {
            const current = await registry.load();
            check(current && current.checkpoint.digest === expected.digest &&
                current.checkpoint.epoch === expected.epoch, 'stale membership');
            const { members } = current.list;
            const existing = members.find(member => member.deviceId === recipient);
            let checkpoint = expected;
            if (existing) {
                check(existing.capabilities.length === capabilities.length &&
                    existing.capabilities.every((cap, i) => cap === capabilities[i]), 'role changed');
                await verifyMemberProof(vaultId, ownerKey, recipient, proof);
            } else {
                const issuer = vaultMembership(vaultId, ownerKey, expected);
                const next = await issuer.issue(link.identity, [...members, { deviceId: recipient, proof, capabilities }]);
                checkpoint = await registry.commit(expected, next.list);
                digest = checkpoint.digest;
            }
            return registry.approve(link.identity, recipient, request, checkpoint);
        });
    });
    await beforeDispatch();
    return digest;
}

/** Serve an update only to an existing member. Unlike inviteMember this
 * operation cannot create a grant, even after revocation in another tab. */
export async function offerRefresh(db: IDBDatabase, fileId: string, vaultId: string, options: MemberLink) {
    const link = pin(options, 'refresh');
    const { identity, peer: recipient } = link;
    const ownerKey = identity.publicKey;
    const lookup = browserMembership(db, fileId, vaultId, ownerKey, link.check);
    const active = await lookup.load();
    check(active, 'missing membership');
    active.guard(recipient);
    const { checkpoint } = active;
    const channel = await address(link, { vaultId, ownerKey, recipient });
    const { current: beforeDispatch } = lookup.policy(checkpoint.digest);
    await runExchange({ ...channel, beforeDispatch }, endpoint => {
        const registry = browserMembership(db, fileId, vaultId, ownerKey, endpoint.check);
        return offerMembership(endpoint, async (request, proof) => {
            await verifyMemberProof(vaultId, ownerKey, recipient, proof);
            return registry.approve(identity, recipient, request, checkpoint);
        });
    });
    await beforeDispatch();
    return checkpoint.digest;
}

async function receiveList(db: IDBDatabase, fileId: string, options: MemberLink, invitation: Invitation,
    purpose: 'enroll' | 'refresh') {
    const link = pin(options, purpose);
    const { vaultId, ownerKey, recipient } = invitation;
    check(link.identity.publicKey === recipient && link.peer === ownerKey, 'enrollment target');
    const channel = await address(link, { vaultId, ownerKey, recipient });
    const lookup = browserMembership(db, fileId, vaultId, ownerKey, link.check);
    const existing = purpose === 'refresh' ? await lookup.load() : undefined;
    if (purpose === 'refresh') {
        check(existing, 'missing membership');
        existing.guard(recipient);
    }
    const { proof } = await vaultMembership(vaultId, ownerKey, null).prove(link.identity);
    let installed: MembershipCheckpoint | undefined;
    const beforeDispatch = async () => {
        const head = installed ?? existing?.checkpoint;
        if (head) await lookup.policy(head.digest).current();
    };
    await runExchange({ ...channel, beforeDispatch }, endpoint => {
        const registry = browserMembership(db, fileId, vaultId, ownerKey, endpoint.check);
        const joining = registry.join(recipient, existing?.checkpoint);
        return requestMembership(endpoint, joining.request, proof, async reply => {
            installed = await joining.accept(reply);
            return installed;
        });
    });
    check(installed, 'enrollment incomplete');
    await beforeDispatch();
    return installed.digest;
}

/** Both the owner and the vault must have been pinned independently of
 * messages on this channel. Pairing alone must never invoke this operation.
 */
export function joinVault(db: IDBDatabase, fileId: string, options: MemberLink, invitation: Invitation) {
    return receiveList(db, fileId, options, invitation, 'enroll');
}

export function receiveRefresh(db: IDBDatabase, fileId: string, vaultId: string, options: MemberLink) {
    return receiveList(db, fileId, options, {
        vaultId, ownerKey: options.peer.key, recipient: options.identity.publicKey
    }, 'refresh');
}
