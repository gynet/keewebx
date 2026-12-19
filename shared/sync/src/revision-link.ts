import { check, encode, hash, isDigest, type Identity } from '@keewebx/crypto';
import { route, type Pair } from '@keewebx/p2p/pairing';
import { runExchange, type ExchangeEndpoint, type ExchangeHandler } from '@keewebx/p2p';
import { validateNetwork, type Network, type PairTransport } from '@keewebx/p2p/transport';

/** A pairing is only an address. A caller must separately authorize this
 * direction of storage access and abort the link on revocation or lock.
 */
export interface RevisionLink {
    readonly transport: PairTransport;
    readonly network: Network;
    readonly identity: Identity;
    readonly peer: Pair;
    readonly vaultId: string;
    readonly grant: (vaultId: string, peer: string) => string | undefined;
    readonly signal: AbortSignal;
    /** If present, bind the signed handshake to the same verified owner list.
     * A peer with an older list or a legacy session cannot downgrade this check.
     */
    readonly membership?: { readonly digest: string; current(): Promise<void> };
}

/** Pin the recipient and the local grant before any asynchronous lookup. */
export function pinLink({ transport, identity, peer, vaultId, network, signal, grant, membership }: RevisionLink) {
    const { key, secret } = peer;
    const { publicKey } = identity;
    const validKey = (value: string) => typeof value === 'string' && /^04[0-9a-f]{128}$/.test(value);
    check(isDigest(vaultId) && isDigest(secret) && validKey(key) && validKey(publicKey) && key !== publicKey,
        'revision target');
    const policy = membership && { digest: membership.digest, current: membership.current.bind(membership) };
    check(membership === undefined || (policy && isDigest(policy.digest)), 'membership digest');
    const grantId = grant(vaultId, key);
    check(!signal.aborted && isDigest(grantId), 'access denied');
    const { relays, stun, turn } = validateNetwork(network);
    return {
        transport, vaultId, signal, grant, grantId, membership: policy,
        identity: { publicKey, sign: identity.sign.bind(identity) },
        peer: { key, secret },
        network: { relays: [...relays], stun: [...stun], turn }
    };
}

export type RevisionEndpoint = ExchangeEndpoint;

/** One authenticated, directional batch. Ordinary two-way vault sessions
 * never negotiate this protocol or receive storage traffic. The room and the
 * signed handshake both bind the vault, the publisher and the storage node.
 */
export async function runRevisionLink(options: ReturnType<typeof pinLink>, role: 'publish' | 'store',
    create: (endpoint: RevisionEndpoint) => ExchangeHandler) {
    const { transport, identity, vaultId, network, signal, grant, grantId } = options;
    const { key: peer, secret } = options.peer;
    const publisher = role === 'publish' ? identity.publicKey : peer;
    const node = role === 'publish' ? peer : identity.publicKey;
    function authorized() {
        check(!signal.aborted && grant(vaultId, peer) === grantId, 'access denied');
    }
    authorized();
    const { membership } = options;
    if (membership) await membership.current();
    const base = await hash(encode('kwx/revision-link/1', vaultId, publisher, node).buffer);
    const room = await route(await hash(encode('revision-room', base, secret).buffer), network, 'revision');
    // Discovery stays pairwise. Disagreement fails during authentication,
    // before any offer, without exposing a membership identifier to relays.
    const scope = membership ? await hash(encode('kwx/revision-members/1', base, membership.digest).buffer) : base;
    authorized();

    return runExchange({
        name: 'revision', transport, room, identity, scope, peer, signal, check: authorized, retryOnPeerFailure: true,
        beforeDispatch: membership && (() => membership.current())
    }, create);
}
