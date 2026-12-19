import { check, encode, hash, isDigest } from '@keewebx/crypto';
import { maxRosterBytes, maxRosterChanges, type PrivateNetwork, type RosterUpdate } from '@keewebx/mesh';
import { route, runExchange } from '@keewebx/p2p';
import { pin, type MemberLink } from '../membership/link';
import { networkContact } from './contacts';

// Include the outer array and separators, in addition to each bounded list.
const maxPayload = maxRosterChanges * (maxRosterBytes + 1) + 1;
type Action = 'offer' | 'request' | 'recover';
type Phase = 'since' | 'update' | 'recover' | 'attested' | 'installed' | 'end' | 'done';

function checkpoint(fields: string[]) {
    const [, version, digest] = fields;
    const epoch = Number(version);
    check(fields.length === 3 && Number.isSafeInteger(epoch) && epoch > 0 &&
        String(epoch) === version && isDigest(digest), 'roster checkpoint');
    return { epoch, digest };
}

function pack(value: unknown, limit: number) {
    const data = new TextEncoder().encode(JSON.stringify(value));
    check(data.byteLength <= limit, 'roster length');
    return data.buffer;
}

function decode(bytes: ArrayBuffer | undefined, limit: number) {
    check(bytes && bytes.byteLength > 0 && bytes.byteLength <= limit, 'roster length');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

function unpack(fields: string[], bytes?: ArrayBuffer): RosterUpdate {
    const changes: unknown = decode(bytes, maxPayload);
    check(Array.isArray(changes) && changes.length <= maxRosterChanges, 'roster changes');
    // The registry authenticates each list and checks continuity before committing.
    return { ...checkpoint(fields), changes };
}

/** Resolve the current contact for each attempt, including after a restart.
 * Bind lookup to this exact roster until the channel takes over the guard. */
export async function reconcileMembers(db: IDBDatabase, network: PrivateNetwork, options: Omit<MemberLink, 'peer'>,
    device: string, action: Action) {
    options.current();
    const initial = network.roster;
    if (action === 'recover') {
        check(initial.list.adminKey === device || initial.list.adminKey === network.deviceId, 'network administrator');
    }
    const peer = await networkContact(db, network, device);
    options.current();
    check(network.roster === initial, 'network changed');
    return refreshNetwork(network, { ...options, peer }, action);
}

/** Refresh an existing admission without disclosing any catalog or vault.
 * The host pins both identities before discovery. The direction is part of
 * the authenticated scope, and no incoming message can grant membership. */
export async function refreshNetwork(network: PrivateNetwork, options: MemberLink, action: Action) {
    // Both endpoints must explicitly choose recovery for this particular peer.
    // An ordinary refresh cannot be upgraded by an incoming frame.
    const purpose = action === 'recover' ? 'recovery' : 'roster';
    const link = pin(options, purpose);
    const { identity, peer, transport, signal, name } = link;
    const initial = network.roster;
    let digest = initial.digest;
    const { networkId, adminKey } = initial.list;
    const offering = action === 'recover' ? identity.publicKey === adminKey : action === 'offer';
    const [source, receiver] = offering ? [identity.publicKey, peer] : [peer, identity.publicKey];
    check(identity.publicKey === network.deviceId && (action === 'recover' ? source === adminKey :
        action === 'offer' || action === 'request'), 'roster endpoint');
    const scope = await hash(encode('kwx/' + purpose + '/1', networkId, adminKey, source, receiver).buffer);
    const secret = await hash(encode(purpose + '-room', scope, link.secret).buffer);
    const room = await route(secret, link.network, purpose);
    const beforeDispatch = () => network.checkPeer(peer, digest);
    const current = () => {
        link.check();
        check(network.roster.digest === digest, 'network changed');
    };
    await runExchange({ transport, identity, peer, room, scope, signal, name, beforeDispatch, check: current }, endpoint => {
        const pending = !offering && action === 'recover' ? network.beginRecovery(peer, endpoint.check) : undefined;
        let phase: Phase = offering ? 'since' : 'update';
        if (action === 'recover') phase = offering ? 'recover' : 'attested';
        return {
            async ready() {
                if (pending) return endpoint.send(['recover', String(initial.list.epoch), digest, pending.request.challenge]);
                if (!offering) await endpoint.send(['since', String(initial.list.epoch), digest]);
            },
            async message(fields, bytes) {
                check(fields[0] === phase && phase !== 'done', 'roster phase');
                if (phase === 'since') {
                    check(!bytes, 'roster request');
                    const answer = await network.rosterFor(peer, checkpoint(fields));
                    phase = 'installed';
                    return endpoint.send(['update', String(answer.epoch), answer.digest], pack(answer.changes, maxPayload));
                }
                if (phase === 'recover') {
                    check(fields.length === 4 && !bytes, 'roster challenge');
                    const request = { ...checkpoint(fields.slice(0, 3)), challenge: fields[3] };
                    const reply = await network.recoveryFor(peer, request, endpoint.check);
                    phase = 'installed';
                    return endpoint.send(['attested', reply.signature], pack(reply.list, maxRosterBytes));
                }
                if (phase === 'update' || phase === 'attested') {
                    if (pending) {
                        check(fields.length === 2, 'roster recovery');
                        digest = await pending.install({ signature: fields[1], list: decode(bytes, maxRosterBytes) });
                    } else {
                        digest = await network.catchUp(peer, unpack(fields, bytes), endpoint.check);
                    }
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
