import { check, encode, hash, isDigest, type Identity } from '@keewebx/crypto';
import {
    offerMembership, requestMembership, vaultMembership, verifyMemberProof, type MemberCapability, type MembershipCheckpoint
} from '@keewebx/mesh';
import { route, runExchange, validateNetwork, type Network, type Pair, type PairTransport } from '@keewebx/p2p';
import { browserMembership } from './registry';

interface MemberLink {
    readonly transport: PairTransport;
    readonly network: Network;
    readonly identity: Identity;
    readonly peer: Pair;
    readonly signal: AbortSignal;
    // The host must invalidate the session on lock, unpair or cancellation.
    current(): void;
}

interface Approval {
    readonly expected: MembershipCheckpoint;
    readonly recipient: string;
    readonly capabilities: readonly MemberCapability[];
}

interface Invitation {
    readonly vaultId: string;
    readonly ownerKey: string;
    readonly recipient: string;
}

function pin(options: MemberLink) {
    const { transport, network, identity, peer, signal } = options;
    const { key, secret } = peer;
    const { publicKey } = identity;
    check(!signal.aborted && isDigest(secret) && /^04[0-9a-f]{128}$/.test(publicKey) &&
        /^04[0-9a-f]{128}$/.test(key) && key !== publicKey, 'enrollment target');
    const { relays, stun, turn } = validateNetwork(network);
    return {
        transport, signal, peer: key, secret,
        check() {
            check(!signal.aborted, 'enrollment link aborted');
            options.current();
        },
        identity: { publicKey, sign: identity.sign.bind(identity) },
        network: { relays: [...relays], stun: [...stun], turn }
    };
}

// No vault ID, device key or roster digest goes into a discovery service.
// The pair secret and the authenticated scope separate roles and vaults.
async function address(link: ReturnType<typeof pin>, { vaultId, ownerKey, recipient }: Invitation) {
    check(isDigest(vaultId), 'enrollment vault');
    link.check();
    const scope = await hash(encode('kwx/enroll/1', vaultId, ownerKey, recipient).buffer);
    const secret = await hash(encode('enroll-room', scope, link.secret).buffer);
    const room = await route(secret, link.network, 'enroll');
    const { transport, identity, peer, signal, check: current } = link;
    return { name: 'enrollment', transport, identity, peer, scope, signal, room, check: current };
}

/** Grant exactly the locally selected roles to this paired device. A retry
 * against the current list is idempotent. Changing roles or restoring access
 * after revocation requires a new decision against the new checkpoint.
 */
export async function inviteMember(db: IDBDatabase, fileId: string, options: MemberLink, approval: Approval) {
    const link = pin(options);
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

/** Both the owner and the vault must have been pinned independently of
 * messages on this channel. Pairing alone must never invoke this operation.
 */
export async function joinVault(db: IDBDatabase, fileId: string, options: MemberLink, invitation: Invitation) {
    const link = pin(options);
    const { vaultId, ownerKey, recipient } = invitation;
    check(link.identity.publicKey === recipient && link.peer === ownerKey, 'enrollment target');
    const channel = await address(link, { vaultId, ownerKey, recipient });
    const lookup = browserMembership(db, fileId, vaultId, ownerKey, link.check);
    const { proof } = await vaultMembership(vaultId, ownerKey, null).prove(link.identity);
    let installed: MembershipCheckpoint | undefined;
    const beforeDispatch = async () => {
        if (installed) await lookup.policy(installed.digest).current();
    };
    await runExchange({ ...channel, beforeDispatch }, endpoint => {
        const registry = browserMembership(db, fileId, vaultId, ownerKey, endpoint.check);
        const joining = registry.join(recipient);
        return requestMembership(endpoint, joining.request, proof, async reply => {
            installed = await joining.accept(reply);
            return installed;
        });
    });
    check(installed, 'enrollment incomplete');
    await beforeDispatch();
    return installed.digest;
}
