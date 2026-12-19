import { check, encode, hash } from '@keewebx/crypto';
import { exchangeCatalog, type PrivateNetwork } from '@keewebx/mesh';
import { route, runExchange } from '@keewebx/p2p';
import { pin, type MemberLink } from '../membership/link';
import { networkContact } from './contacts';
import { exchangeHistory } from './history-exchange';
import { exchangeInitial } from './initial-exchange';
import type { OpenHistory } from './repair';

/** Resolve the pairwise discovery secret from the pinned membership. Only
 * exchange the roster digest inside the authenticated channel so mismatched
 * versions can fail immediately without publishing a directory or vault ID.
 */
export async function reconcileCatalog(db: IDBDatabase, network: PrivateNetwork,
    options: Omit<MemberLink, 'peer'>, device: string, mode?: 'with-initial' | 'with-history',
    histories: readonly OpenHistory[] = []) {
    options.current();
    const roster = network.roster;
    const copies = mode === 'with-initial' || mode === 'with-history';
    if (copies) {
        check(roster.member(network.deviceId)?.role === 'member' && roster.member(device)?.role === 'member',
            'initial copies require editors');
    }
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
    // Both editors must explicitly opt in. Keep the original catalog-only
    // exchange in its own room, with exactly the same frames as before.
    const protocol = mode === 'with-history' ? 'kwx/network-history-channel/1' :
        copies ? 'kwx/network-initial-channel/1' : 'kwx/network-catalog-channel/1';
    const scope = await hash(encode(protocol, networkId, adminKey, endpoints).buffer);
    const secret = await hash(encode('network-catalog-room', scope, link.secret).buffer);
    const room = await route(secret, link.network, 'catalog');
    const beforeDispatch = () => network.checkPeer(peer, roster.digest);
    let initial: ReturnType<typeof exchangeInitial> | undefined;
    await runExchange({ name, transport, identity, peer, scope, room, signal, check: current, beforeDispatch,
        peerFailure: 'retry-once' },
        endpoint => {
            const history = mode === 'with-history' ? exchangeHistory(db, network, peer, endpoint, histories) : undefined;
            if (copies) initial = exchangeInitial(db, network, peer, endpoint, history);
            return exchangeCatalog(endpoint, network, peer, initial);
        });
    current();
    await beforeDispatch();
    return initial?.result();
}
