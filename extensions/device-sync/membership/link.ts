import { check, encode, hash, isDigest, type Identity } from '@keewebx/crypto';
import { route, validateNetwork, type Network, type Pair, type PairTransport } from '@keewebx/p2p';

export interface MemberLink {
    readonly transport: PairTransport;
    readonly network: Network;
    readonly identity: Identity;
    readonly peer: Pair;
    readonly signal: AbortSignal;
    // The host must invalidate the session on lock, unpair or cancellation.
    current(): void;
}

export interface Invitation {
    readonly vaultId: string;
    readonly ownerKey: string;
    readonly recipient: string;
}

const names = {
    enroll: 'enrollment', revoke: 'revocation', refresh: 'refresh', introduce: 'introduction', roster: 'roster',
    admit: 'network admission', recovery: 'roster recovery', catalog: 'network catalog'
};

export function pin(options: MemberLink, purpose: keyof typeof names) {
    const name = names[purpose];
    const { transport, network, identity, peer, signal } = options;
    const { key, secret } = peer;
    const { publicKey } = identity;
    check(!signal.aborted && isDigest(secret) && /^04[0-9a-f]{128}$/.test(publicKey) &&
        /^04[0-9a-f]{128}$/.test(key) && key !== publicKey, name + ' target');
    const { relays, stun, turn } = validateNetwork(network);
    return {
        transport, signal, peer: key, secret, name, purpose,
        check() {
            check(!signal.aborted, name + ' link aborted');
            options.current();
        },
        identity: { publicKey, sign: identity.sign.bind(identity) },
        network: { relays: [...relays], stun: [...stun], turn }
    };
}

// No vault ID, device key or roster digest goes into a discovery service.
// The pair secret and the authenticated scope separate roles and vaults.
export async function address(link: ReturnType<typeof pin>, { vaultId, ownerKey, recipient }: Invitation) {
    check(isDigest(vaultId), link.name + ' vault');
    link.check();
    const scope = await hash(encode('kwx/' + link.purpose + '/1', vaultId, ownerKey, recipient).buffer);
    const secret = await hash(encode(link.purpose + '-room', scope, link.secret).buffer);
    const room = await route(secret, link.network, link.purpose);
    const { transport, identity, peer, signal, check: current } = link;
    return { name: link.name, transport, identity, peer, scope, signal, room, check: current };
}
