import { check, encode, hash, isDigest, nonce, type Identity } from '@keewebx/crypto';
import { openNetwork, type PrivateNetwork } from './network';
import type { NetworkStore } from './network-store';
import { pinNetwork, proveNetworkMember, verifyAdmissionProof, verifyRoster,
    type NetworkMember, type NetworkPin,
    type NetworkRoster, type SignedRoster } from './network-roster';
import { maxMembers, validEpoch, validKey, validSignature } from './validation';

/** Commit to exactly one addition to the administrator's selected roster.
 * Only the salted commitment belongs in the invitation. The offer itself
 * travels inside the authenticated channel, after both sides compare codes.
 */
export interface AdmissionOffer extends NetworkPin {
    readonly role: NetworkMember['role'];
    readonly joined: number;
    readonly previousDigest: string;
    readonly salt: string;
}

export function prepareAdmission(network: PrivateNetwork, role: NetworkMember['role']): AdmissionOffer {
    const { list, digest } = network.roster;
    check(list.adminKey === network.deviceId, 'network administrator');
    check(list.members.length < maxMembers && validEpoch(list.epoch + 1), 'network full');
    check(role === 'member' || role === 'storage-only', 'admission role');
    return Object.freeze({ ...pinNetwork(list), joined: list.epoch + 1, previousDigest: digest, role, salt: nonce() });
}

export function admissionCommitment(offer: AdmissionOffer) {
    const { networkId, adminKey } = pinNetwork(offer);
    const { joined, role, previousDigest, salt } = offer;
    check(validEpoch(joined) && joined > 1 && isDigest(previousDigest) && isDigest(salt) &&
        (role === 'member' || role === 'storage-only'), 'invalid admission');
    return hash(encode('kwx/network-admission/2', networkId, adminKey, joined, role, previousDigest, salt).buffer);
}

function matches(roster: NetworkRoster, offer: AdmissionOffer, device: string) {
    const { networkId, adminKey, joined, previousDigest, role } = offer;
    const member = roster.member(device);
    return roster.list.networkId === networkId && roster.list.adminKey === adminKey &&
        roster.list.epoch === joined && roster.list.previousDigest === previousDigest &&
        member?.joined === joined && member.role === role;
}

/** The target is the pinned channel peer, never a key or role from the request.
 * If a reply was lost, only the same admission at the same head can be replayed.
 */
export async function checkAdmission(network: PrivateNetwork, offer: AdmissionOffer, device: string) {
    const roster = network.roster;
    check(network.deviceId === offer.adminKey && roster.list.adminKey === offer.adminKey &&
        roster.list.networkId === offer.networkId && validKey(device) && device !== offer.adminKey,
        'admission target');
    const pending = roster.digest === offer.previousDigest && roster.list.epoch + 1 === offer.joined &&
        !roster.member(device);
    check(pending || matches(roster, offer, device), 'admission superseded');
    await network.checkRoster(roster.digest);
    return roster;
}

export interface AdmissionProof {
    readonly proof: string;
    readonly discoveryKey: string;
}

export async function admitDevice(network: PrivateNetwork, offer: AdmissionOffer, device: string,
    { proof, discoveryKey }: AdmissionProof, current: () => void) {
    current();
    check(validSignature(proof) && validKey(discoveryKey), 'admission proof');
    const expected = Object.freeze({ ...offer });
    const before = await checkAdmission(network, expected, device);
    current();
    check(network.roster === before, 'admission superseded');
    const member = { deviceId: device, role: expected.role, joined: expected.joined, proof, discoveryKey };
    const existing = before.member(device);
    if (existing) {
        check(existing.discoveryKey === discoveryKey, 'changed admission key');
        await verifyAdmissionProof(expected, member);
        await network.checkRoster(before.digest);
        current();
        return before;
    }
    return network.changeMembers([...before.list.members, member], current);
}

/** An approved invite is not a recovery mechanism for an existing local
 * network. An identical retry can acknowledge an installed head but cannot
 * replace a newer roster, a local removal or any existing catalog data.
 */
export async function requestAdmission(offer: AdmissionOffer, commitment: string, local: Identity,
    store: NetworkStore, current: () => void, discoveryKey: string) {
    current();
    check(validKey(discoveryKey), 'admission discovery key');
    const expected = Object.freeze({ ...offer });
    const pin = pinNetwork(expected);
    check(local.publicKey !== pin.adminKey && await admissionCommitment(expected) === commitment,
        'admission commitment');
    const sameAdmission = (head: NetworkRoster) => matches(head, expected, local.publicKey) &&
        head.member(local.publicKey)?.discoveryKey === discoveryKey;
    const saved = await store.read();
    if (saved) {
        const known = await verifyRoster(pin, saved.state.roster);
        check(sameAdmission(known), 'different local admission');
    }
    current();
    const { proof } = await proveNetworkMember(pin, local, expected.joined, expected.role, discoveryKey);
    current();
    return {
        proof, discoveryKey,
        async install(list: SignedRoster, digest: string) {
            current();
            const head = await verifyRoster(pin, list);
            check(head.digest === digest && sameAdmission(head), 'admission mismatch');
            current();
            if (!saved) {
                const first = await openNetwork(pin, local, store, current, { roster: head.list, digest });
                first.close();
            }
            const installed = await openNetwork(pin, local, store, current);
            check(installed.roster.digest === digest, 'admission readback');
            // Signing and ICE path validation may outlive a local revocation.
            // Keep the readback generation pinned until the receipt is dispatched.
            const checkReceipt = () => installed.checkPeer(pin.adminKey, digest);
            await checkReceipt();
            return checkReceipt;
        }
    };
}
