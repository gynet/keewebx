import { check, encode, hash } from '@keewebx/crypto';
import { route, runExchange, validateNetwork, type ExchangeEndpoint } from '@keewebx/p2p';
import { browserIntroductions } from './introductions';
import type { MemberLink } from './link';
import { browserMembership } from './registry';

type ReaderLink = Omit<MemberLink, 'peer'> & { readonly ownerKey: string; readonly peer: string };

// Prove liveness in both directions. There is deliberately no data exchange,
// pairing, catalog disclosure or authority to perform another operation.
function presence(endpoint: ExchangeEndpoint, initiator: boolean) {
    let expected: 'seen' | 'present' | 'end' | undefined = initiator ? 'seen' : 'present';
    return {
        async ready() {
            if (initiator) await endpoint.send(['present']);
        },
        async message(fields: string[], bytes?: ArrayBuffer) {
            check(!bytes && fields.length === 1 && fields[0] === expected, 'presence frame');
            if (expected === 'present') {
                expected = 'end';
                return endpoint.send(['seen']);
            }
            if (expected === 'end') return endpoint.finish();
            expected = undefined;
            await endpoint.end();
        }
    };
}

/** The caller selects a local contact, never a route or a pairing secret.
 * Report only a completed check against this exact local roster. It says
 * nothing about newer epochs that neither reader has received yet.
 */
export async function checkPresence(db: IDBDatabase, fileId: string, vaultId: string, options: ReaderLink) {
    const { ownerKey, peer, signal, transport, identity: device } = options;
    const identity = { publicKey: device.publicKey, sign: device.sign.bind(device) };
    const { relays, stun, turn } = validateNetwork(options.network);
    const network = { relays: [...relays], stun: [...stun], turn };
    const current = () => {
        check(!signal.aborted, 'presence aborted');
        options.current();
    };
    const registry = browserMembership(db, fileId, vaultId, ownerKey, current);
    const roster = await registry.load();
    check(roster, 'missing membership');
    const contacts = browserIntroductions(db, fileId, roster, current);
    const { first, second, secret, digest } = await contacts.lookup(identity.publicKey, peer);
    const scope = await hash(encode('kwx/presence/1', digest, first, second).buffer);
    const room = await route(await hash(encode('presence-room', scope, secret).buffer), network, 'presence');
    const { current: beforeDispatch } = registry.policy(digest);
    await runExchange({
        name: 'presence', transport, room, identity, scope, peer, signal, check: current, beforeDispatch
    }, endpoint => presence(endpoint, first === identity.publicKey));
    await beforeDispatch();
    return { peer, digest };
}
