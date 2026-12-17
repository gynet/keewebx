import { check, isDigest, nonce, type Identity } from '@keewebx/crypto';
import { followRoster, rosterUpdate, type RosterCheckpoint, type RosterUpdate } from './network-history';
import {
    attestRecovery, extendIndex, recoveryChallenge, verifyIndex,
    type CheckpointIndex, type RecoveryReply, type RecoveryRequest
} from './network-recovery';
import {
    networkCatalog, publishShare, restoreCatalog, shareKey, stopShare,
    type NetworkState, type ShareEvent, type ShareKey, type SharedVault
} from './network-catalog';
import {
    issueRoster, pinNetwork, proveNetworkMember, verifyRoster,
    type NetworkMember, type NetworkPin, type NetworkRoster, type SignedRoster
} from './network-roster';
import type { NetworkStore, RosterChange } from './network-store';

export type NetworkBootstrap = 'create' | { readonly roster: SignedRoster; readonly digest: string };

interface CommitOptions {
    change?: RosterChange;
    session?: () => void;
    expectedDigest?: string;
}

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
    let closed = false, checkingWrite = false;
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
        check(!checkingWrite, 'network write pending');
    }

    function admitted() {
        current();
        check(roster.member(deviceId), 'not a network member');
    }

    function connection(peer: string, digest: string) {
        admitted();
        check(peer !== deviceId && roster.member(peer) && roster.digest === digest, 'unauthorized network peer');
    }

    async function confirmWrite(expected: NetworkRoster, version: number, snapshot: typeof catalog, change?: RosterChange) {
        try {
            const saved = await store.read();
            check(saved && saved.generation === version, 'network changed');
            const readback = await verifyRoster(pin, saved.state.roster);
            check(readback.digest === expected.digest, 'network readback');
            snapshot.checkReadback(saved.state);
            if (change?.kind === 'advance' && change.checkpoints) {
                await verifyIndex(readback, saved.checkpoints, change.checkpoints);
            } else if (change?.kind === 'recover') {
                check(!saved.previous?.length && !saved.checkpoints, 'network history readback');
            }
        } catch (error) {
            close();
            throw error;
        }
    }

    // Signatures are checked before writing. Publish changes only after the store
    // confirms the commit. Concurrent writers must reopen after losing a CAS.
    async function commit(before: number, state: NetworkState, next: NetworkRoster,
        { change, session, expectedDigest }: CommitOptions = {}) {
        current();
        check(generation === before, 'network changed');
        const updated = state === catalog.state ? catalog : networkCatalog(next, state.shares, state.removed);
        if (expectedDigest !== undefined) {
            check((await updated.summary()).digest === expectedDigest, 'catalog mismatch');
            await persisted(before);
            session?.();
        }
        if (state === catalog.state) return;
        let committed: boolean;
        try {
            committed = await store.save(before, state, () => { current(); session?.(); }, change);
        } catch (error) {
            // A failed transaction may reflect lost trust or just a full disk.
            // Keep existing leases only if the same state is still readable.
            await persisted(before);
            throw error;
        }
        if (!committed) {
            close();
            throw Error('network changed');
        }
        const changed = next !== roster;
        // Do not expose new permissions or acknowledge a delta until the
        // exact catalog and the roster have both been read back.
        checkingWrite = true;
        if (changed) invalidate();
        try { await confirmWrite(next, before + 1, updated, change); }
        finally { checkingWrite = false; }
        // Storage has advanced even if the host locked while committing.
        try { current(); } catch (error) { close(); throw error; }
        generation++;
        roster = next;
        catalog = updated;
        if (!changed) {
            for (const id of leases.keys()) if (!updated.available(id)) invalidate(id);
        }
    }

    async function applyRoster(before: number, next: NetworkRoster,
        superseded: readonly SignedRoster[] = [roster.list], session?: () => void) {
        if (next === roster) return;
        let checkpoints: CheckpointIndex | undefined;
        if (deviceId === pin.adminKey) {
            const saved = await persisted(before);
            session?.();
            checkpoints = await extendIndex(local, roster, saved.checkpoints, superseded, next);
        }
        const change: RosterChange = { kind: 'advance', previous: superseded, checkpoints };
        await commit(before, { ...catalog.state, roster: next.list }, next, { change, session });
    }

    async function persisted(before: number) {
        let saved;
        try { saved = await store.read(); }
        catch (error) { close(); throw error; }
        admitted();
        check(generation === before, 'network changed');
        if (!saved || saved.generation !== before) {
            close();
            throw Error('network changed');
        }
        return saved;
    }

    async function merge(before: number, event: ShareEvent) {
        const state = await catalog.merge([event], current);
        await commit(before, state, roster);
    }

    return Object.freeze({
        close,
        get roster() { admitted(); return roster; },
        get deviceId() { admitted(); return deviceId; },
        get generation() { admitted(); return generation; },
        get shares() {
            admitted();
            return catalog.events.filter((event): event is SharedVault => event.kind === 'shared' && catalog.visible(event));
        },
        async checkRoster(digest: string) {
            admitted();
            check(roster.digest === digest, 'network changed');
            await persisted(generation);
        },
        async changeMembers(members: readonly NetworkMember[], session?: () => void) {
            session?.();
            admitted();
            const before = generation;
            const next = await issueRoster(pin, local, roster, members);
            await applyRoster(before, next, [roster.list], session);
            return next;
        },
        /** Relaying a signed update requires no signing authority. Gaps fail closed. */
        async acceptRoster(update: SignedRoster) {
            current();
            const before = generation;
            const next = await verifyRoster(pin, update, roster);
            await applyRoster(before, next);
        },
        /** Verify the current durable admission again at dispatch, including during handshake. */
        async checkPeer(peer: string, digest: string) {
            connection(peer, digest);
            await persisted(generation);
        },
        /** Only the host's authenticated, previously enrolled peer may request history. */
        async rosterFor(peer: string, checkpoint: RosterCheckpoint) {
            connection(peer, roster.digest);
            const before = generation;
            const known = { epoch: checkpoint.epoch, digest: checkpoint.digest };
            const saved = await persisted(before);
            const update = await rosterUpdate(deviceId, peer, roster, saved.previous ?? [], known);
            await persisted(before);
            return update;
        },
        async catchUp(peer: string, update: RosterUpdate, session?: () => void) {
            connection(peer, roster.digest);
            session?.();
            const before = generation;
            const { head, previous } = await followRoster(deviceId, peer, roster, update);
            session?.();
            if (previous.length) await applyRoster(before, head, previous, session);
            else await confirmWrite(head, before, catalog);
            connection(peer, head.digest);
            return head.digest;
        },
        /** A separate, explicitly opened channel to the pinned administrator.
         * Never fall back to this path on a failed ordinary history check. */
        beginRecovery(peer: string, session: () => void) {
            connection(peer, roster.digest);
            session();
            check(peer === pin.adminKey, 'network administrator');
            const before = generation;
            const { request, verifyReply } = recoveryChallenge(roster, deviceId);
            return Object.freeze({
                request,
                async install(reply: RecoveryReply) {
                    session();
                    const head = await verifyReply(reply);
                    session();
                    await commit(before, { ...catalog.state, roster: head.list }, head, { change: { kind: 'recover' }, session });
                    connection(peer, head.digest);
                    return head.digest;
                }
            });
        },
        async recoveryFor(peer: string, { epoch, digest, challenge }: RecoveryRequest, session: () => void) {
            connection(peer, roster.digest);
            session();
            check(deviceId === pin.adminKey, 'network administrator');
            const before = generation;
            const saved = await persisted(before);
            const request = { epoch, digest, challenge };
            const reply = await attestRecovery(local, roster, saved.checkpoints, peer, request, () => {
                session();
                admitted();
                check(generation === before, 'network changed');
            });
            await persisted(before);
            session();
            return reply;
        },
        async catalogFor(peer: string, digest: string) {
            connection(peer, digest);
            const before = generation;
            const summary = await catalog.summary();
            await persisted(before);
            return summary;
        },
        async receiveCatalog(peer: string, digest: string, events: readonly ShareEvent[], expected: string,
            session: () => void) {
            connection(peer, digest);
            check(isDigest(expected), 'catalog digest');
            session();
            const before = generation;
            const state = await catalog.merge(events, () => { current(); session(); });
            await commit(before, state, roster, { session, expectedDigest: expected });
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
