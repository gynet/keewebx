import { check, type Identity } from '@keewebx/crypto';
import type { PrivateNetwork, ShareKey } from '@keewebx/mesh';
import type { Network, PairTransport } from '@keewebx/p2p';
import { verifyRevisionSnapshot, type RevisionSnapshot } from '@keewebx/sync/revision';
import { finishAdmission } from './admission-channel';
import { reconcileCatalog } from './catalog-channel';
import { stagedHistory } from './history';
import { pairForNetwork, type NetworkPairEvents, type NetworkPairIntent } from './pair';
import { browserAdmissions } from './pending';
import { openRegistry } from './registry';
import { repairParents, type OpenHistory } from './repair';
import { initialCopy } from './replicas';
import { reconcileMembers } from './roster-channel';
import { readProfile } from './trust';

interface SessionOptions {
    identity: Identity;
    transport: PairTransport;
    network: Network;
    allowed(): boolean;
    localHistories?(): Promise<readonly OpenHistory[]>;
}

/** One short-lived management session. Only an explicit invitation creates
 * an administrator. A guest obtains its pin from the authenticated exchange.
 * Opening a session or reading local state never opens a transport.
 */
export function networkSession(db: IDBDatabase, options: SessionOptions) {
    const { identity, transport, network, allowed } = options;
    const controller = new AbortController();
    const { signal } = controller;
    const active = () => !signal.aborted && allowed();
    const current = () => check(active(), 'network session closed');
    const link = { identity, transport, network, signal, current };
    const attempts = browserAdmissions(db, identity.publicKey, current);
    let registry: PrivateNetwork | undefined;
    let pairing: { stop(): void } | undefined;
    let busy = false;

    async function exclusive<T>(operation: () => Promise<T>) {
        current();
        check(!busy && !pairing, 'network operation in progress');
        busy = true;
        try {
            const result = await operation();
            current();
            return result;
        } finally { busy = false; }
    }

    function reset() {
        pairing?.stop();
        pairing = undefined;
        registry?.close();
        registry = undefined;
    }

    async function open(create: boolean) {
        current();
        reset();
        const result = await openRegistry(db, identity, current, create);
        if (!active()) result?.close();
        current();
        registry = result;
        return result;
    }

    async function pair(invitation: string | undefined, events: Omit<NetworkPairEvents, 'current'>) {
        let intent: NetworkPairIntent;
        if (invitation === undefined) {
            const admin = await open(true);
            check(admin, 'missing network profile');
            intent = { network: admin };
        } else {
            check(!await readProfile(db, identity, current), 'already enrolled');
            intent = { invitation };
        }
        // The transport may outlive the initial call. Invalidate its callbacks
        // as soon as it is canceled, even if this host starts another invite.
        let cancel: (() => void) | undefined;
        const handle = {
            stop() {
                if (pairing !== handle) return;
                pairing = undefined;
                cancel?.();
            }
        };
        pairing = handle;
        const live = () => pairing === handle && active();
        try {
            const job = await pairForNetwork(db, transport, identity, network, intent, 'member', {
                ...events, current: live,
                complete(id) {
                    if (!live()) return;
                    handle.stop();
                    events.complete(id);
                },
                failed(reason) {
                    if (!live()) return;
                    handle.stop();
                    events.failed(reason);
                }
            });
            cancel = job.stop;
            if (!live()) {
                job.stop();
                throw Error('network pairing canceled');
            }
            return { stop: handle.stop, accept: job.accept };
        } catch (error) {
            handle.stop();
            throw error;
        }
    }

    return Object.freeze({
        signal,
        close() {
            controller.abort();
            reset();
        },
        open: () => exclusive(() => open(false)),
        pending: attempts.pending,
        discard: (id: string) => exclusive(() => attempts.discard(id)),
        pair: (invitation: string | undefined, events: Omit<NetworkPairEvents, 'current'>) =>
            exclusive(() => pair(invitation, events)),
        finish: (id: string) => exclusive(async () => {
            reset();
            const pin = await finishAdmission(db, link, id);
            const result = await open(false);
            check(result && result.roster.list.networkId === pin.networkId &&
                result.roster.list.adminKey === pin.adminKey, 'network admission changed');
            return result;
        }),
        reconcile: (device: string, action: 'offer' | 'request' | 'recover') => exclusive(async () => {
            check(registry, 'network not open');
            return reconcileMembers(db, registry, link, device, action);
        }),
        publishInitial: (snapshot: RevisionSnapshot) => exclusive(async () => {
            check(registry, 'network not open');
            const network = registry;
            const verified = await verifyRevisionSnapshot(snapshot.revision.vaultId, snapshot);
            current();
            const { vaultId, revisionId, deviceId, parents } = verified.revision;
            check(deviceId === network.deviceId && !parents.length, 'initial copy owner');
            // If the tab closed between the two commits, only the identical
            // starting point may resume the existing publication.
            const existing = network.shares.find(share => share.vaultId === vaultId);
            check(!existing || (existing.originalOwner === deviceId && existing.initialRevisionId === revisionId),
                'vault already shared');
            const share = existing ?? await network.publish(vaultId, revisionId);
            await initialCopy(db, network, share).save(verified, current);
            return share;
        }),
        readInitial: (share: ShareKey) => exclusive(async () => {
            check(registry, 'network not open');
            return initialCopy(db, registry, share).read();
        }),
        publishVersion: (share: ShareKey, snapshot: RevisionSnapshot) => exclusive(async () => {
            check(registry && registry.deviceId === share.originalOwner, 'history owner');
            await stagedHistory(db, registry, share).save(snapshot, current);
        }),
        catalog: (device: string, mode?: 'with-initial' | 'with-history') => exclusive(async () => {
            check(registry, 'network not open');
            const network = registry;
            const targets = mode === 'with-history' ? await options.localHistories?.() ?? [] : undefined;
            current();
            const copies = await reconcileCatalog(db, network, link, device, mode, targets);
            if (!copies) return;
            current();
            const histories = targets ?? await options.localHistories?.() ?? [];
            current();
            const repair = await repairParents(db, network, histories, signal, current);
            return { ...copies, ...repair };
        })
    });
}
