import { check, deriveDiscoverySecret, type DiscoveryKeys } from '@keewebx/crypto';
import type { NetworkMember, NetworkRoster } from './network-roster';

function endpoint(member: NetworkMember) {
    return [member.deviceId, member.joined, member.role, member.discoveryKey];
}

/** Both devices derive this address from the verified member list. Bind the
 * two admissions, not the list digest: a peer that missed an unrelated
 * addition still needs to find us to request the intervening signed lists.
 * Possession of this address confers no right to exchange data.
 */
export async function memberSecret(roster: NetworkRoster, local: string, peer: string, keys: DiscoveryKeys) {
    const { networkId, adminKey } = roster.list;
    const a = roster.member(local), b = roster.member(peer);
    check(local !== peer && local !== adminKey && peer !== adminKey && a && b, 'discovery endpoints');
    check(a.discoveryKey && a.discoveryKey === keys.publicKey && b.discoveryKey, 'missing discovery key');
    const [first, second] = local < peer ? [a, b] : [b, a];
    const info = new TextEncoder().encode(JSON.stringify([
        'kwx/network-discovery/1', networkId, adminKey, endpoint(first), endpoint(second)
    ]));
    return deriveDiscoverySecret(keys.privateKey, b.discoveryKey, networkId, info);
}
