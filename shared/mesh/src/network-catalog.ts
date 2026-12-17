import { check, hash, isDigest, nonce, verify, type Identity } from '@keewebx/crypto';
import type { NetworkPin, NetworkRoster, SignedRoster } from './network-roster';
import { fields, items, validEpoch, validKey, validSignature } from './validation';

export interface ShareKey {
    readonly originalOwner: string;
    readonly shareId: string;
}

interface Publication extends ShareKey {
    readonly networkId: string;
    readonly joined: number;
    readonly signature: string;
}

export interface SharedVault extends Publication {
    readonly kind: 'shared';
    readonly vaultId: string;
    readonly initialRevisionId: string;
}

export interface StoppedShare extends Publication {
    readonly kind: 'stopped';
}

export type ShareEvent = SharedVault | StoppedShare;

/** One device's durable state. Never transmit local preferences with the catalog. */
export interface NetworkState {
    readonly roster: SignedRoster;
    readonly shares: readonly ShareEvent[];
    readonly removed: readonly string[];
}

// Bound verification and storage. Never make room by dropping a stop record.
const maxShares = 1024;

export function shareKey({ originalOwner, shareId }: ShareKey) {
    check(validKey(originalOwner) && isDigest(shareId), 'share identity');
    return originalOwner + '/' + shareId;
}

type UnsignedShare = Omit<SharedVault, 'signature'> | Omit<StoppedShare, 'signature'>;

function payload(pin: NetworkPin, event: UnsignedShare) {
    const { kind, networkId, originalOwner, joined, shareId } = event;
    check(networkId === pin.networkId && validKey(originalOwner) && validEpoch(joined) &&
        isDigest(shareId) && (kind === 'shared' || kind === 'stopped'), 'share fields');
    const row = ['kwx/network-share/1', pin.adminKey, networkId, originalOwner, joined, shareId, kind];
    if (kind === 'shared') {
        check(isDigest(event.vaultId) && isDigest(event.initialRevisionId), 'shared vault');
        row.push(event.vaultId, event.initialRevisionId);
    }
    return row;
}

function message(pin: NetworkPin, event: UnsignedShare) {
    return new TextEncoder().encode(JSON.stringify(payload(pin, event)));
}

function copy(pin: NetworkPin, event: ShareEvent): ShareEvent {
    check(typeof event === 'object' && event !== null, 'share fields');
    const common = ['kind', 'networkId', 'originalOwner', 'joined', 'shareId', 'signature'];
    fields(event, Object.getOwnPropertyDescriptor(event, 'kind')?.value === 'shared'
        ? [...common, 'vaultId', 'initialRevisionId'] : common);
    const result = Object.freeze({ ...event });
    check(validSignature(result.signature), 'share signature');
    payload(pin, result);
    return result;
}

function current(roster: NetworkRoster, event: ShareEvent) {
    const member = roster.member(event.originalOwner);
    return member?.joined === event.joined && member.role === 'member';
}

export async function publishShare(roster: NetworkRoster, owner: Identity, vaultId: string, initialRevisionId: string) {
    const originalOwner = owner.publicKey;
    const member = roster.member(originalOwner);
    check(member?.role === 'member', 'share owner');
    const body = { kind: 'shared' as const, networkId: roster.list.networkId, originalOwner, joined: member.joined,
        shareId: nonce(), vaultId, initialRevisionId };
    return Object.freeze({ ...body, signature: await owner.sign(message(roster.list, body)) });
}

export async function stopShare(roster: NetworkRoster, owner: Identity, share: SharedVault) {
    const { networkId, originalOwner, joined, shareId } = share;
    check(originalOwner === owner.publicKey && current(roster, share), 'share owner');
    const body = { kind: 'stopped' as const, networkId, originalOwner, joined, shareId };
    return Object.freeze({ ...body, signature: await owner.sign(message(roster.list, body)) });
}

function compare(a: ShareEvent, b: ShareEvent) {
    const left = shareKey(a), right = shareKey(b);
    return left < right ? -1 : left > right ? 1 : 0;
}

export function networkCatalog(roster: NetworkRoster, shares: readonly ShareEvent[], removed: readonly string[]) {
    const indexed = new Map(shares.map(event => [shareKey(event), event]));
    const hidden = new Set(removed);
    check(indexed.size === shares.length && removed.length === hidden.size &&
        removed.every(key => indexed.get(key)?.kind === 'shared'), 'network catalog');
    const events = Object.freeze(shares.filter(event => current(roster, event)).sort(compare));
    const available = new Set(events.filter(e => e.kind === 'shared').map(shareKey));
    const state: NetworkState = Object.freeze({ roster: roster.list, shares, removed });

    function active(key: ShareKey) {
        const event = indexed.get(shareKey(key));
        check(event?.kind === 'shared' && current(roster, event), 'share inactive');
        return event;
    }

    return Object.freeze({
        state, events, active,
        available(id: string) { return available.has(id) && !hidden.has(id); },
        visible(key: ShareKey) { return !hidden.has(shareKey(active(key))); },
        digest() {
            // Neither randomized signatures nor local removals affect convergence.
            return hash(new TextEncoder().encode(JSON.stringify([
                'kwx/network-catalog/1', roster.digest, events.map(event => payload(roster.list, event))
            ])).buffer);
        },
        async merge(input: ShareEvent) {
            const event = copy(roster.list, input);
            check(current(roster, event), 'share owner');
            const key = shareKey(event);
            const prior = indexed.get(key);
            await verify(event.originalOwner, message(roster.list, event), event.signature);
            if (prior) {
                check(event.joined === prior.joined, 'share tenure');
                if (prior.kind === 'stopped') return state;
                if (event.kind === 'shared') {
                    check(prior.vaultId === event.vaultId && prior.initialRevisionId === event.initialRevisionId,
                        'share fork');
                    return state;
                }
            }
            check(prior || shares.length < maxShares, 'network catalog full');
            const next = prior ? shares.map(item => item === prior ? event : item) : [...shares, event];
            return Object.freeze({ roster: roster.list, shares: Object.freeze(next),
                removed: Object.freeze(removed.filter(id => id !== key)) });
        },
        local(key: ShareKey, remove: boolean) {
            const id = shareKey(active(key));
            if (hidden.has(id) === remove) return state;
            return Object.freeze({ ...state, removed: Object.freeze(remove
                ? [...removed, id] : removed.filter(item => item !== id)) });
        }
    });
}

export async function restoreCatalog(roster: NetworkRoster, stored: NetworkState) {
    fields(stored, ['roster', 'shares', 'removed']);
    const shares = Object.freeze(items(stored.shares, maxShares).map(event => copy(roster.list, event)));
    const removed = Object.freeze(items(stored.removed, maxShares));
    // Keep withdrawn and suspended records, even after the original device has left.
    for (const event of shares) await verify(event.originalOwner, message(roster.list, event), event.signature);
    return networkCatalog(roster, shares, removed);
}
