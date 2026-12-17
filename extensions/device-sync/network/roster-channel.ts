import { check, encode, hash, isDigest } from '@keewebx/crypto';
import { maxRosterBytes, maxRosterChanges, type PrivateNetwork, type RosterUpdate } from '@keewebx/mesh';
import { route, runExchange } from '@keewebx/p2p';
import { pin, type MemberLink } from '../membership/link';
import { networkContact } from './contacts';

// Include the outer array and separators, in addition to each bounded list.
const maxPayload = maxRosterChanges * (maxRosterBytes + 1) + 1;

function checkpoint(fields: string[]) {
    const [, version, digest] = fields;
    const epoch = Number(version);
    check(fields.length === 3 && Number.isSafeInteger(epoch) && epoch > 0 &&
        String(epoch) === version && isDigest(digest), 'roster checkpoint');
    return { epoch, digest };
}

function pack({ changes }: RosterUpdate) {
    const data = new TextEncoder().encode(JSON.stringify(changes));
    check(data.byteLength <= maxPayload, 'roster length');
    return data.buffer;
}

function unpack(fields: string[], bytes?: ArrayBuffer): RosterUpdate {
    check(bytes && bytes.byteLength > 0 && bytes.byteLength <= maxPayload, 'roster length');
    const changes: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    check(Array.isArray(changes) && changes.length <= maxRosterChanges, 'roster changes');
    // The registry authenticates each list and checks continuity before committing.
    return { ...checkpoint(fields), changes };
}

/** Resolve the current contact for each attempt, including after a restart.
 * Bind lookup to this exact roster until the channel takes over the guard. */
export async function reconcileMembers(db: IDBDatabase, network: PrivateNetwork, options: Omit<MemberLink, 'peer'>,
    device: string, direction: 'offer' | 'request') {
    options.current();
    const initial = network.roster;
    const peer = await networkContact(db, network, device);
    options.current();
    check(network.roster === initial, 'network changed');
    return refreshNetwork(network, { ...options, peer }, direction);
}

/** Refresh an existing admission without disclosing any catalog or vault.
 * The host pins both identities before discovery. The direction is part of
 * the authenticated scope, and no incoming message can grant membership. */
export async function refreshNetwork(network: PrivateNetwork, options: MemberLink, direction: 'offer' | 'request') {
    const link = pin(options, 'roster');
    const { identity, peer, transport, signal, name } = link;
    const initial = network.roster;
    let digest = initial.digest;
    const offering = direction === 'offer';
    check(identity.publicKey === network.deviceId && (offering || direction === 'request'), 'roster endpoint');
    const [source, receiver] = offering ? [identity.publicKey, peer] : [peer, identity.publicKey];
    const { networkId, adminKey } = initial.list;
    const scope = await hash(encode('kwx/roster/1', networkId, adminKey, source, receiver).buffer);
    const secret = await hash(encode('roster-room', scope, link.secret).buffer);
    const room = await route(secret, link.network, 'roster');
    const beforeDispatch = () => network.checkPeer(peer, digest);
    const current = () => {
        link.check();
        check(network.roster.digest === digest, 'network changed');
    };
    await runExchange({ transport, identity, peer, room, scope, signal, name, beforeDispatch, check: current }, endpoint => {
        let phase: 'since' | 'update' | 'installed' | 'end' | 'done' = offering ? 'since' : 'update';
        return {
            async ready() {
                if (!offering) await endpoint.send(['since', String(initial.list.epoch), digest]);
            },
            async message(fields, bytes) {
                check(fields[0] === phase && phase !== 'done', 'roster phase');
                if (phase === 'since') {
                    check(!bytes, 'roster request');
                    const answer = await network.rosterFor(peer, checkpoint(fields));
                    phase = 'installed';
                    return endpoint.send(['update', String(answer.epoch), answer.digest], pack(answer));
                }
                if (phase === 'update') {
                    digest = await network.catchUp(peer, unpack(fields, bytes), endpoint.check);
                    phase = 'end';
                    return endpoint.send(['installed', digest]);
                }
                check(!bytes, 'roster receipt');
                if (phase === 'installed') {
                    check(fields.length === 2 && fields[1] === digest, 'roster receipt');
                    phase = 'done';
                    return endpoint.end();
                }
                check(fields.length === 1 && phase === 'end', 'roster end');
                phase = 'done';
                endpoint.finish();
            }
        };
    });
    current();
    await beforeDispatch();
    return digest;
}
