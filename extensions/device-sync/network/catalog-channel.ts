import { check, encode, hash } from '@keewebx/crypto';
import { exchangeCatalog, type PrivateNetwork } from '@keewebx/mesh';
import { route, runExchange } from '@keewebx/p2p';
import { pin, type MemberLink } from '../membership/link';
import { networkContact } from './contacts';

/** Resolve the pairwise discovery secret from the pinned membership. Only
 * exchange the roster digest inside the authenticated channel so mismatched
 * versions can fail immediately without publishing a directory or vault ID.
 */
export async function reconcileCatalog(db: IDBDatabase, network: PrivateNetwork,
    options: Omit<MemberLink, 'peer'>, device: string) {
    options.current();
    const roster = network.roster;
    const { networkId, adminKey } = roster.list;
    const contact = await networkContact(db, network, device);
    const link = pin({ ...options, peer: contact }, 'catalog');
    const { transport, identity, peer, signal, name } = link;
    const current = () => {
        link.check();
        check(network.roster === roster && network.deviceId === identity.publicKey, 'network changed');
    };
    current();
    const endpoints = [identity.publicKey, peer].sort();
    const scope = await hash(encode('kwx/network-catalog-channel/1', networkId, adminKey, endpoints).buffer);
    const secret = await hash(encode('network-catalog-room', scope, link.secret).buffer);
    const room = await route(secret, link.network, 'catalog');
    const beforeDispatch = () => network.checkPeer(peer, roster.digest);
    await runExchange({ name, transport, identity, peer, scope, room, signal, check: current, beforeDispatch,
        peerFailure: 'retry-once' },
        endpoint => exchangeCatalog(endpoint, network, peer));
    current();
    await beforeDispatch();
}
