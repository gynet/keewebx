import { check, nonce, type Identity } from '@keewebx/crypto';
import {
    networkCatalog, publishShare, restoreCatalog, shareKey, stopShare, type NetworkState, type ShareEvent, type ShareKey, type SharedVault
} from './network-catalog';
import {
    issueRoster, pinNetwork, proveNetworkMember, verifyRoster,
    type NetworkMember, type NetworkPin, type NetworkRoster, type SignedRoster
} from './network-roster';

export interface NetworkStore {
    read(): Promise<{ generation: number; state: NetworkState } | undefined>;
    /** Compare and swap one local generation, calling guard immediately before commit. */
    save(expectedGeneration: number, state: NetworkState, guard: () => void): Promise<boolean>;
}

export type NetworkBootstrap = 'create' | { readonly roster: SignedRoster; readonly digest: string };

async function initialize(pin: NetworkPin, local: Identity, store: NetworkStore, guard: () => void,
    bootstrap?: NetworkBootstrap) {
    if (!bootstrap) {
        const saved = await store.read();
        check(saved && Number.isSafeInteger(saved.generation) && saved.generation > 0, 'missing network');
        const roster = await verifyRoster(pin, saved.state.roster);
        return { roster, generation: saved.generation, catalog: await restoreCatalog(roster, saved.state) };
    }
    let roster: NetworkRoster;
    if (bootstrap === 'create') {
        check(local.publicKey === pin.adminKey, 'network administrator');
        roster = await issueRoster(pin, local, undefined, [await proveNetworkMember(pin, local, 1)]);
    } else {
        const { digest } = bootstrap;
        roster = await verifyRoster(pin, bootstrap.roster);
        check(roster.digest === digest && roster.member(local.publicKey), 'network admission');
    }
    const catalog = networkCatalog(roster, Object.freeze([]), Object.freeze([]));
    check(await store.save(0, catalog.state, guard), 'network already exists');
    return { roster, generation: 1, catalog };
}

/** One instance per active network in one device profile. Pin both the administrator
 * and the initial digest via authenticated pairing. Never bootstrap from discovery.
 * The host supplies authenticated peer keys, a session guard and atomic storage.
 */
export async function openNetwork(input: NetworkPin, local: Identity, store: NetworkStore, guard: () => void,
    bootstrap?: NetworkBootstrap) {
    guard();
    const pin = pinNetwork(input);
    const deviceId = local.publicKey;
    let { generation, roster, catalog } = await initialize(pin, local, store, guard, bootstrap);
    guard();
    let closed = false;
    const leases = new Map<string, { controller: AbortController; grantId: string }>();

    function invalidate(id?: string) {
        if (id !== undefined) {
            const lease = leases.get(id);
            leases.delete(id);
            lease?.controller.abort();
            return;
        }
        const old = [...leases.values()];
        leases.clear();
        for (const lease of old) lease.controller.abort();
    }

    function close() {
        closed = true;
        invalidate();
    }

    function current() {
        guard();
        check(!closed && local.publicKey === deviceId, 'network closed');
    }

    function admitted() {
        current();
        check(roster.member(deviceId), 'not a network member');
    }

    function connection(peer: string, digest: string) {
        admitted();
        check(peer !== deviceId && roster.member(peer) && roster.digest === digest, 'unauthorized network peer');
    }

    // Signatures are checked before writing. Publish changes only after the store
    // confirms the commit. Concurrent writers must reopen after losing a CAS.
    async function commit(before: number, state: NetworkState, next: NetworkRoster) {
        current();
        check(generation === before, 'network changed');
        if (state === catalog.state) return;
        const updated = networkCatalog(next, state.shares, state.removed);
        if (!await store.save(before, state, current)) {
            close();
            throw Error('network changed');
        }
        current();
        generation++;
        const changed = next !== roster;
        roster = next;
        catalog = updated;
        if (changed) invalidate();
        else {
            for (const id of leases.keys()) if (!updated.available(id)) invalidate(id);
        }
    }

    async function applyRoster(before: number, next: NetworkRoster) {
        if (next !== roster) await commit(before, { ...catalog.state, roster: next.list }, next);
    }

    async function merge(before: number, event: ShareEvent) {
        const state = await catalog.merge(event);
        await commit(before, state, roster);
    }

    return Object.freeze({
        close,
        get roster() { admitted(); return roster; },
        get generation() { admitted(); return generation; },
        get shares() {
            admitted();
            return catalog.events.filter((event): event is SharedVault => event.kind === 'shared' && catalog.visible(event));
        },
        async changeMembers(members: readonly NetworkMember[]) {
            admitted();
            const before = generation;
            const next = await issueRoster(pin, local, roster, members);
            await applyRoster(before, next);
            return next;
        },
        /** Relaying a signed update requires no signing authority. Gaps fail closed. */
        async acceptRoster(update: SignedRoster) {
            current();
            const before = generation;
            const next = await verifyRoster(pin, update, roster);
            await applyRoster(before, next);
        },
        async catalogFor(peer: string, digest: string) {
            connection(peer, digest);
            const before = generation;
            const summary = await catalog.digest();
            const saved = await store.read();
            connection(peer, digest);
            check(generation === before, 'network changed');
            if (saved?.generation !== generation) {
                close();
                throw Error('network changed');
            }
            return { digest: summary, events: catalog.events };
        },
        async receive(peer: string, digest: string, event: ShareEvent) {
            connection(peer, digest);
            await merge(generation, event);
        },
        async publish(vaultId: string, initialRevisionId: string) {
            admitted();
            check(!catalog.events.some(item => item.kind === 'shared' && item.vaultId === vaultId),
                'vault already shared');
            const before = generation;
            const share = await publishShare(roster, local, vaultId, initialRevisionId);
            await merge(before, share);
            return share;
        },
        async stop(key: ShareKey) {
            admitted();
            const before = generation;
            const event = await stopShare(roster, local, catalog.active(key));
            await merge(before, event);
            return event;
        },
        async setRemoved(key: ShareKey, remove: boolean) {
            admitted();
            check(typeof remove === 'boolean', 'local removal');
            await commit(generation, catalog.local(key, remove), roster);
        },
        /** Reuse one lease per share. Check its guard again in the write transaction
         * and compare the local generation there to exclude other tabs' changes. */
        transfer(key: ShareKey) {
            admitted();
            const share = catalog.active(key);
            check(catalog.visible(share), 'share removed');
            const id = shareKey(share);
            const lease = leases.get(id) ?? { controller: new AbortController(), grantId: nonce() };
            leases.set(id, lease);
            const digest = roster.digest;
            const { grantId, controller: { signal } } = lease;
            function active() {
                admitted();
                check(!signal.aborted && roster.digest === digest && catalog.visible(share), 'share inactive');
            }
            return Object.freeze({
                share, digest, grantId, signal, guard: active,
                peer(peer: string, peerDigest: string) {
                    active();
                    connection(peer, peerDigest);
                }
            });
        }
    });
}

export type PrivateNetwork = Awaited<ReturnType<typeof openNetwork>>;
