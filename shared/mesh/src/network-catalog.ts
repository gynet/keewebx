import { check, hash, isDigest, nonce, verify, type Identity } from '@keewebx/crypto';
import { catalogDigest, maxShares } from './network-catalog-index';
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

    // The index contains only active tenures. Signatures are randomized and
    // local visibility is private, so neither affects the comparison.
    async function summarize() {
        const entries = await Promise.all(events.map(async event => Object.freeze([
            shareKey(event), event.kind === 'stopped' ? null : await hash(message(roster.list, event).buffer)
        ] as const)));
        const index = Object.freeze(entries);
        const retainedCount = indexed.size - index.length;
        return Object.freeze({ digest: await catalogDigest(roster.digest, index), index, events, retainedCount });
    }
    let summary: ReturnType<typeof summarize> | undefined;

    function active(key: ShareKey) {
        const event = indexed.get(shareKey(key));
        check(event?.kind === 'shared' && current(roster, event), 'share inactive');
        return event;
    }

    return Object.freeze({
        state, events, active,
        // Compare against already verified records, including suspended
        // owners and private removals that are absent from the wire digest.
        checkReadback(saved: NetworkState) {
            const records = items(saved.shares, maxShares);
            const removals = items(saved.removed, maxShares);
            check(records.length === shares.length && removals.length === removed.length &&
                removals.every((id, i) => removed[i] === id), 'catalog readback');
            records.forEach((item, i) => {
                const row = copy(roster.list, item);
                check(row.signature === shares[i].signature &&
                    JSON.stringify(payload(roster.list, row)) === JSON.stringify(payload(roster.list, shares[i])),
                    'catalog readback');
            });
        },
        available(id: string) { return available.has(id) && !hidden.has(id); },
        visible(key: ShareKey) { return !hidden.has(shareKey(active(key))); },
        summary() { return summary ??= summarize(); },
        async merge(input: readonly ShareEvent[], guard: () => void) {
            // Detach the entire batch before the first asynchronous verification.
            const batch = items(input, maxShares).map(item => copy(roster.list, item));
            const next = new Map(indexed);
            const seen = new Set<string>();
            let changed = false;
            for (const event of batch) {
                guard();
                check(current(roster, event), 'share owner');
                const key = shareKey(event);
                check(!seen.has(key), 'duplicate share');
                seen.add(key);
                const prior = indexed.get(key);
                await verify(event.originalOwner, message(roster.list, event), event.signature);
                if (!prior) {
                    check(next.size < maxShares, 'network catalog full');
                    next.set(key, event);
                    changed = true;
                    continue;
                }
                check(event.joined === prior.joined, 'share tenure');
                if (prior.kind === 'stopped') continue;
                if (event.kind === 'shared') {
                    check(prior.vaultId === event.vaultId && prior.initialRevisionId === event.initialRevisionId,
                        'share fork');
                    continue;
                }
                next.set(key, event);
                changed = true;
            }
            guard();
            if (!changed) return state;
            return Object.freeze({ roster: roster.list, shares: Object.freeze([...next.values()]),
                removed: Object.freeze(removed.filter(id => next.get(id)?.kind === 'shared')) });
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
