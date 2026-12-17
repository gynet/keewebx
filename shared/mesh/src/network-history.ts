import { check, isDigest } from '@keewebx/crypto';
import { copyRoster, verifyRoster, type NetworkRoster, type SignedRoster } from './network-roster';
import { items, validEpoch } from './validation';

// Each list includes every member's proof. Bound retained identities, the
// size of a reply and the work one authenticated peer can cause per request.
export const maxRosterChanges = 16;

export interface RosterCheckpoint {
    readonly epoch: number;
    readonly digest: string;
}

export interface RosterUpdate extends RosterCheckpoint {
    readonly changes: readonly SignedRoster[];
}

function distance(from: number, to: number) {
    const count = to - from;
    check(validEpoch(from) && validEpoch(to) && count >= 0 && count <= maxRosterChanges, 'network history unavailable');
    return count;
}

function continuous(roster: NetworkRoster, key: string, since: number) {
    const member = roster.member(key);
    check(member && member.joined <= since, 'network admission changed');
}

// Verify every link. A signed head alone cannot prove descent from the
// recipient's checkpoint, or distinguish an uninterrupted membership from
// removal followed by a new admission of the same public key.
export async function followRoster(local: string, peer: string, anchor: NetworkRoster,
    { epoch, digest, changes }: RosterUpdate) {
    const since = anchor.list.epoch;
    const count = distance(since, epoch);
    check(isDigest(digest) && changes?.length === count, 'network history length');
    const chain = items(changes, maxRosterChanges).map(list => copyRoster(anchor.list, list));
    let head = anchor;
    const previous: SignedRoster[] = [];
    for (const list of chain) {
        check(list.epoch === head.list.epoch + 1, 'network history gap');
        previous.push(head.list);
        head = await verifyRoster(anchor.list, list, head);
        continuous(head, local, since);
        continuous(head, peer, since);
    }
    check(head.list.epoch === epoch && head.digest === digest, 'network history fork');
    return { head, previous: Object.freeze(previous) };
}

export async function rosterUpdate(local: string, peer: string, head: NetworkRoster,
    previous: readonly SignedRoster[], { epoch, digest }: RosterCheckpoint): Promise<RosterUpdate> {
    const count = distance(epoch, head.list.epoch);
    continuous(head, local, epoch);
    continuous(head, peer, epoch);
    const target = { epoch: head.list.epoch, digest: head.digest };
    if (!count) {
        check(digest === head.digest, 'network history fork');
        return Object.freeze({ ...target, changes: Object.freeze([]) });
    }
    const history = items(previous, maxRosterChanges);
    check(history.length >= count, 'network history unavailable');
    // Read only the suffix this peer already has permission to see. The
    // storage adapter is not trusted to select or validate the chain.
    const [first, ...rest] = history.slice(-count).map(list => copyRoster(head.list, list));
    const anchor = await verifyRoster(head.list, first);
    check(anchor.list.epoch === epoch && anchor.digest === digest, 'network history fork');
    const update = Object.freeze({ ...target, changes: Object.freeze([...rest, head.list]) });
    await followRoster(local, peer, anchor, update);
    return update;
}
