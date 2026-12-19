import { isWritableLocalVault, vaultRoot } from 'app/vault-sync-host';
import { openedLocalHash, registerLocalSaves } from 'hooks/local-save';
import { prepareLocalRevision } from './revisions/local-save';
import { hasLocalVersions } from './revisions/snapshots';
import { recoverStagedParents } from './network/repair';
import { useEffect, useState } from 'preact/hooks';
import { getSessionAccess } from 'comp/app/session-access';
import { storageKey } from 'comp/settings/storage-namespace';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { check, hash, isDigest, nonce } from '@keewebx/crypto';
import { Permissions } from '@keewebx/mesh';
import { createTurnGrant, type Network, type PairTransport, type TurnInput } from '@keewebx/p2p/transport';
import { offerId, ownerTag, type ShareSource } from '@keewebx/sync/catalog';
import { replicate, retryDelay, type Replication } from '@keewebx/sync/replication';
import { pair, type PairFailure, route } from '@keewebx/p2p/pairing';
import { allowed, canManageDevices, canPairDevice, clean, eligible, ownsVault, recoveryGuard, vaultHost, reviewPlan } from './host';
import { browserMembership } from './membership/registry';
import type { StorageTarget } from './revisions/destinations';
import { deviceNames, normalizeMemberName, type MemberLabel } from './member-state';
import { selfName, saveSelfName } from './device-name';
import { HeadlessCatalogs } from './headless-catalogs';
import { addDevice, saveDeviceLabel, saveProposedName, cacheDb, Device, devices, removeDevice, deviceIdentity, Peer, grantSecret, state, stopGrants, update } from './store';
import type { networkSession } from './network/host';
import { observeOutbox } from './revisions/resume';
import type { ConnectionState } from './progress';
import { rememberManagementVaults } from './management';
import { readPreferences, savedNetwork } from './services';
import { RemovalDelivery, type GrantCheck, type Disconnected } from './removals';
import { scope, enablePeer, seedBase, sourceDevice, syncGrant } from './enrollment';

// Loading the app offline or viewing a paused vault must not initialize WebRTC.
declare function require(module: '@keewebx/p2p/browser'): typeof import('@keewebx/p2p/browser');
declare function require(module: './revisions/publisher'): typeof import('./revisions/publisher');
declare function require(module: './network/host'): typeof import('./network/host');
const browserTransport: PairTransport = {
    open: (...args) => require('@keewebx/p2p/browser').trystero.open(...args)
};

const preference = storageKey('deviceSync.v1');
interface Link {
    file: FileModel;
    peer: Peer;
    status: ConnectionState;
    session?: Replication;
    savingReview?: boolean;
    failures?: number;
    retry?: number;
    timer?: number;
    stamp?: number;
    checkAfter?: number;
}
const preferences = () => readPreferences(() => localStorage.getItem(preference));

class Runtime {
    private current = preferences();
    private cancelPairing?: () => void;
    private networkManagement?: ReturnType<typeof networkSession>;
    private managementRequest = 0;
    private catalogTask = false;
    private membershipRevision = 0;
    private pauseNotSaved = false;
    get temporaryPause() { return this.pauseNotSaved; }
    get config() { return this.current; }
    get turn() { return this.current.network.turn; }
    private removals = new RemovalDelivery();
    readonly headless = new HeadlessCatalogs(() => this.notify(), (device, name, current) =>
        this.proposed(device, name, current));
    private permissions = new Permissions();
    private links = new Map<string, Link>();
    private generation = 0;
    private catalogEpoch = 0;
    private withdrawals = 0;
    private mutations = new WeakSet<FileModel>();
    private receiptVersions = new WeakMap<FileModel, number>();
    private disconnects = new Set<Disconnected>();
    onDisconnect(listener: Disconnected) {
        this.disconnects.add(listener);
        return () => { this.disconnects.delete(listener); };
    }
    private listeners = new Set<() => void>();
    private stopped = false;
    private loading = new Map<FileModel, symbol>();
    private loaded = new Set<FileModel>();
    private checkedHistory = new WeakMap<FileModel, FileModel['db']>();
    private historyReads = new AbortController();
    private outboxes = new Map<FileModel, AbortController>();
    private index(file: FileModel, key: string) { return file.id + '/' + key; }
    private notify() { this.listeners.forEach(listener => listener()); }
    constructor(private model: AppModel, readonly transport: PairTransport) {}
    subscribe(fn: () => void) {
        this.listeners.add(fn);
        return () => { this.listeners.delete(fn); };
    }
    subscribeSelection(read: () => void) {
        let version = this.catalogEpoch;
        return this.subscribe(() => {
            if (version === this.catalogEpoch) return;
            version = this.catalogEpoch;
            read();
        });
    }
    status(file: FileModel, peer: Pick<Peer, 'key'>) {
        const link = this.links.get(this.index(file, peer.key));
        // A peer locking its vault is normal. Show a manual retry only once
        // the automatic retry cycle has finished.
        return link?.retry ? 'waiting' : link?.status;
    }
    retryFailed(file: FileModel, peer: Pick<Peer, 'key'>) {
        const link = this.links.get(this.index(file, peer.key));
        if (!link || link.status !== 'failed' || !this.active(file)) return;
        link.failures = 0;
        link.retry = Date.now();
        this.tick();
        this.notify();
    }
    receiptVersion(file: FileModel) {
        return this.generation + '/' + (this.receiptVersions.get(file) ?? 0);
    }
    private replaceConfig(next: ReturnType<typeof preferences>) {
        const previous = this.turn;
        // Abort handlers run synchronously and must see the replacement.
        this.current = next;
        if (previous !== this.turn) previous?.revoke();
    }
    reloadPreferences() {
        this.pauseNotSaved = false;
        this.replaceConfig(preferences());
        this.refresh();
    }
    allowTurn(input: TurnInput) {
        check(this.config.enabled && !this.stopped && canPairDevice(this.model), 'disabled by policy');
        const network = savedNetwork(this.config.network);
        const grant = createTurnGrant(input);
        grant.signal.addEventListener('abort', () => {
            if (this.turn === grant) this.directOnly();
        }, { once: true });
        this.replaceConfig({ enabled: true, network: { ...network, turn: grant } });
        this.refresh();
    }
    private forgetTurn() {
        const { enabled, network: { relays, stun } } = this.config;
        if (this.turn) this.replaceConfig({ enabled, network: { relays, stun } });
    }
    directOnly() {
        this.forgetTurn();
        this.refresh();
    }
    configure(enabled: boolean, network: Network) {
        check(!enabled || allowed(this.model), 'disabled by policy');
        const next = { enabled, network: savedNetwork(network) };
        try {
            localStorage.setItem(preference, JSON.stringify(next));
            this.pauseNotSaved = false;
            this.replaceConfig(next);
        } catch (error) {
            this.replaceConfig({ ...next, enabled: false });
            // A full store can still allow deletion. Never leave the user
            // believing a previous opt-in was removed if storage is blocked.
            try {
                localStorage.removeItem(preference);
                this.pauseNotSaved = localStorage.getItem(preference) !== null;
            } catch {
                this.pauseNotSaved = true;
            }
            if (enabled) throw error;
        } finally {
            this.refresh();
        }
    }
    active(file: FileModel) {
        return !this.stopped && this.config.enabled && !document.hidden && navigator.onLine !== false &&
            eligible(this.model, file);
    }
    async manageNetwork(onSkippedVault?: () => void) {
        const generation = this.generation;
        const request = ++this.managementRequest;
        const allowed = () => generation === this.generation && request === this.managementRequest &&
            this.config.enabled && !this.stopped &&
            !document.hidden && navigator.onLine !== false && canManageDevices(this.model);
        this.networkManagement?.close();
        check(allowed(), 'network management unavailable');
        const [db, identity] = await Promise.all([cacheDb(), deviceIdentity()]);
        check(allowed(), 'network management unavailable');
        return this.networkManagement = require('./network/host').networkSession(db, {
            identity, allowed, transport: this.transport, network: this.config.network,
            localHistories: async () => {
                const histories = [];
                for (const file of this.model.files) {
                    if (!this.active(file)) continue;
                    if (!clean(this.model, file)) {
                        onSkippedVault?.();
                        continue;
                    }
                    const current = recoveryGuard(this.model, file, () => {
                        // An edit in one open vault must not interrupt other
                        // transfers. The immutable history never replaces edits.
                        check(allowed() && this.active(file), 'inactive history');
                    });
                    const vaultId = await scope(file);
                    current();
                    histories.push({ fileId: file.id, vaultId, current });
                }
                return histories;
            }
        });
    }
    get catalogBusy() { return this.catalogTask; }
    get membershipVersion() { return this.membershipRevision; }
    async withCatalog<T>(signal: AbortSignal, run: (session: ReturnType<typeof networkSession>) => Promise<T>,
        onSkippedVault?: () => void) {
        // Each device has its own panel, but the runtime owns one session.
        // Reserve it before the first asynchronous read to prevent supersession.
        signal.throwIfAborted();
        check(!this.catalogTask, 'catalog operation in progress');
        this.catalogTask = true;
        let session: ReturnType<typeof networkSession> | undefined;
        const stop = () => session?.close();
        try {
            this.notify();
            session = await this.manageNetwork(onSkippedVault);
            signal.throwIfAborted();
            signal.addEventListener('abort', stop, { once: true });
            return await run(session);
        } finally {
            signal.removeEventListener('abort', stop);
            stop();
            if (this.networkManagement === session) this.networkManagement = undefined;
            this.catalogTask = false;
            this.notify();
        }
    }
    finishCatalog(id: string, signal: AbortSignal) {
        return this.withCatalog(signal, async session => {
            await session.finish(id);
            // Refresh catalog controls without interrupting live vault sync.
            this.membershipRevision++;
            await session.discard(id);
        });
    }
    repairHistory(peer: string, signal: AbortSignal) {
        let skipped = 0;
        return this.withCatalog(signal, async session => {
            const network = await session.open();
            check(network, 'network not open');
            const result = await session.catalog(peer, 'with-history');
            return result && { ...result, skipped };
        }, () => { skipped++; });
    }
    // A grant belongs to one vault. Changing that vault's storage must not
    // tear down authenticated sessions or clear receipts for its siblings.
    private detachVault(file: FileModel, retained?: Link) {
        this.catalogEpoch++;
        this.headless.reset();
        this.loading.delete(file);
        this.loaded.delete(file);
        this.outboxes.get(file)?.abort();
        this.outboxes.delete(file);
        this.receiptVersions.set(file, (this.receiptVersions.get(file) ?? 0) + 1);
        for (const [key, link] of this.links) {
            if (link.file !== file || link === retained) continue;
            this.links.delete(key);
            this.permissions.revoke(file.id, link.peer.key);
            clearTimeout(link.timer);
            void link.session?.close();
        }
    }
    private holdReview(file: FileModel, peer: Peer) {
        const link = this.links.get(this.index(file, peer.key));
        if (link?.file !== file || link.status !== 'review' || !link.session ||
            !peer.grantId || peer.grantId !== link.peer.grantId || peer.secret !== link.peer.secret) return;
        link.savingReview = true;
        return link;
    }
    private async changeVault(file: FileModel, action: 'add' | 'withdraw' | { review: Peer }, change: () => Promise<void | Peer>) {
        check(!this.mutations.has(file), 'vault change in progress');
        this.mutations.add(file);
        if (action === 'withdraw') this.withdrawals++;
        let added: Peer | void = undefined;
        let held: Link | undefined;
        let committed = false;
        try {
            if (action === 'add') {
                // Invalidate an unfinished selection read. Fully loaded vaults
                // keep their sessions, receipts and storage queues.
                this.catalogEpoch++;
                this.loading.delete(file);
            } else {
                // Only the idle review channel can survive. Block exchanges
                // until the decision and its recovery copy have committed.
                if (typeof action === 'object') held = this.holdReview(file, action.review);
                this.detachVault(file, held);
            }
            added = await change();
            committed = true;
            if (typeof action === 'string') this.removals.wake();
        } finally {
            this.mutations.delete(file);
            if (action === 'withdraw') this.withdrawals--;
            if (held && this.links.get(this.index(file, held.peer.key)) === held) {
                delete held.savingReview;
                if (committed && held.status === 'review' && this.active(file) && clean(this.model, file)) {
                    held.session?.resolved();
                } else this.detachVault(file);
            }
            if (added) {
                this.receiptVersions.set(file, (this.receiptVersions.get(file) ?? 0) + 1);
                if (this.loaded.has(file) && this.active(file)) this.connectPeer(file, added);
            }
            this.catalogEpoch++;
            this.tick();
            this.notify();
        }
    }
    private reset(resetNotices = true) {
        this.generation++;
        this.historyReads.abort();
        this.historyReads = new AbortController();
        this.checkedHistory = new WeakMap();
        this.networkManagement?.close();
        this.networkManagement = undefined;
        this.catalogEpoch++;
        this.headless.reset();
        this.permissions.suspend();
        this.cancelPairing?.();
        if (resetNotices) this.removals.reset();
        for (const link of this.links.values()) {
            clearTimeout(link.timer);
            void link.session?.close();
        }
        this.links.clear();
        for (const outbox of this.outboxes.values()) outbox.abort();
        this.outboxes.clear();
        this.loaded.clear();
        this.loading.clear();
    }
    refresh() {
        this.reset();
        this.tick();
        this.notify();
    }
    private nameRevision = 0;
    get deviceNameVersion() { return this.nameRevision; }
    private catalogs = new Set<{ rename(name: string): Promise<void> }>();
    followNames(channel: { rename(name: string): Promise<void> }) {
        this.catalogs.add(channel);
        return () => { this.catalogs.delete(channel); };
    }
    renameSelf(value: string) {
        const name = saveSelfName(value);
        this.nameRevision++;
        this.notify();
        // The saved name will also travel with the next handshake. A peer
        // leaving during this broadcast must not undo a local edit.
        for (const channel of this.catalogs) void channel.rename(name).catch(() => {});
        this.headless.rename(name);
        for (const link of this.links.values()) void link.session?.rename?.(name).catch(() => {});
        return name;
    }
    async proposed(device: Device, name: string, current: () => boolean) {
        if (!current()) return;
        const changed = await saveProposedName(device, name, current);
        if (changed && current()) {
            this.nameRevision++;
            this.notify();
        }
    }
    async labelDevice(device: Device, label: MemberLabel) {
        const generation = this.generation;
        const current = () => generation === this.generation && !this.stopped && canManageDevices(this.model);
        check(current(), 'locked');
        const change = 'name' in label ? { name: normalizeMemberName(label.name) } : label;
        await saveDeviceLabel(device, change, current);
        if (!current()) return;
        if ('name' in change || device.kind === 'headless' || change.kind === 'headless') this.nameRevision++;
        if ('kind' in change) {
            this.headless.relabel(device.key);
            if ((change.kind === 'headless') !== (device.kind === 'headless')) {
                for (const file of this.loaded) {
                    const record = await state(file.id);
                    if (!current()) return;
                    const peer = record.peers.find(p => p.key === device.key);
                    if (!peer || peer.pending || !record.copyGrants?.some(g => g.sync && g.key === device.key)) continue;
                    const id = await offerId(device, vaultRoot(file));
                    if (!record.copyGrants.some(g => g.sync && g.key === device.key && g.id === id) ||
                        !current() || !this.loaded.has(file) || !this.active(file)) continue;
                    const link = this.links.get(this.index(file, peer.key));
                    if (change.kind !== 'headless') this.connectPeer(file, peer);
                    else if (link && !link.savingReview && link.status !== 'review') this.stopLink(link);
                }
            }
        }
        this.notify();
    }
    async revoke(device: Device) {
        check(canManageDevices(this.model), 'locked');
        this.withdrawals++;
        this.reset();
        const current = this.generation;
        try {
            await removeDevice(device, () => current === this.generation && canManageDevices(this.model));
        } finally {
            this.withdrawals--;
            this.refresh();
        }
    }
    catalogVersion() { return this.catalogEpoch; }
    async allowCopy(file: FileModel, device: Device, enabled: boolean) {
        if (!enabled) {
            // Revoke live send and apply permissions before the first storage
            // read. Keep unrelated vaults and their signed receipts intact.
            return this.changeVault(file, 'withdraw', () => this.setCopyGrant(file, device, false));
        }
        check(!this.mutations.has(file), 'grant change in progress');
        await this.setCopyGrant(file, device, true);
    }
    private async setCopyGrant(file: FileModel, device: Device, enabled: boolean) {
        const version = this.catalogVersion();
        const root = vaultRoot(file);
        const id = await offerId(device, root);
        const grant = await syncGrant(file, device);
        const installed = await devices();
        let selected: Peer | undefined;
        await update(file.id, (record, store) => {
            check(version === this.catalogVersion() && eligible(this.model, file) &&
                vaultRoot(file) === root &&
                installed.some(d => d.key === device.key && d.secret === device.secret), 'stale device');
            const grants = (record.copyGrants || []).filter(g => g.key !== device.key);
            if (enabled) {
                check(ownsVault(this.model, file) && this.active(file) && clean(this.model, file), 'inactive');
                grants.push({ key: device.key, id, sync: true });
                selected = enablePeer(record, store, grant);
            } else if (record.copyGrants?.some(g => g.key === device.key && g.sync && g.id === id)) {
                const peer = record.peers.find(p => p.key === device.key && p.secret === grant.secret);
                if (peer) stopGrants(store, file.id, record, grant.scope, peer);
            }
            record.copyGrants = grants;
        });
        if (!enabled) return;
        this.headless.added(file, device.key, id);
        // Do not restart a catalog ICE negotiation to open the separate sync channel.
        if (selected && version === this.catalogVersion() && this.active(file)) this.connectPeer(file, selected);
        this.receiptVersions.set(file, (this.receiptVersions.get(file) ?? 0) + 1);
        this.notify();
    }
    // Called only for a newly received file, after a successful user unlock.
    // Never re-enable a paused/removed grant merely by reopening a stored copy.
    async acceptCopy(file: FileModel, source: ShareSource, bytes: ArrayBuffer) {
        const access = getSessionAccess(this.model), epoch = access.epoch;
        const root = vaultRoot(file);
        const device = await sourceDevice(source, root, await devices());
        const grant = await syncGrant(file, device);
        const head = await hash(bytes);
        const current = () => {
            const info = this.model.fileInfos.get(file.id);
            check(access.isCurrent(epoch) && this.config.enabled && eligible(this.model, file) &&
                vaultRoot(file) === root && info?.shareSource?.id === source.id &&
                info.shareSource.owner === source.owner, 'stale import');
        };
        const installed = await devices();
        check(installed.some(d => d.key === device.key && d.secret === device.secret), 'stale pairing');
        await update(file.id, (record, store) => {
            current();
            check(!record.peers.length && !record.copyGrants?.length && !record.storageGrants?.length, 'existing selection');
            seedBase(enablePeer(record, store, grant), bytes, head);
        }, bytes, undefined, current);
        this.detachVault(file);
        this.tick();
        this.notify();
    }
    async pauseVault(file: FileModel) {
        const access = getSessionAccess(this.model), epoch = access.epoch;
        const current = () => access.state === 'open' && access.isCurrent(epoch) &&
            this.model.files.get(file.id) === file && file.active;
        check(current(), 'inactive');
        await this.changeVault(file, 'withdraw', async () => {
            const vault = await scope(file);
            await update(file.id, (record, store) => {
                check(current(), 'inactive');
                stopGrants(store, file.id, record, vault);
                delete record.copyGrants;
            });
        });
    }
    pause(file: FileModel, peer: Peer) {
        return this.changePeer(file, { peer });
    }
    share(file: FileModel, device: Device, enabled: boolean) {
        return this.changePeer(file, { device, enabled });
    }
    async changeStorageTarget(file: FileModel, device: Device, target: StorageTarget) {
        const { key, checkpoint, selected } = target;
        const generation = this.generation;
        const fileId = file.id, database = file.db;
        // Selecting storage needs no connection. Cancelling a selection is
        // also available while the global switch has detached the runtime.
        const current = recoveryGuard(this.model, file, () => {
            check(generation === this.generation && ownsVault(this.model, file) &&
                canManageDevices(this.model), 'vault changed');
            if (!selected) check(!this.stopped && this.config.enabled && clean(this.model, file), 'inactive');
        });
        const [db, vaultId, paired, owner] = await Promise.all([cacheDb(), scope(file), devices(), deviceIdentity()]);
        current();
        check(key === device.key && paired.some(d => d.key === key && d.secret === device.secret), 'stale pairing');
        check(checkpoint.vaultId === vaultId && checkpoint.ownerKey === owner.publicKey, 'stale destination');
        const registry = browserMembership(db, fileId, vaultId, owner.publicKey, current);
        check(!this.mutations.has(file), 'grant change in progress');
        this.mutations.add(file);
        // A storage change must not restart live editing or unrelated catalogs.
        const previous = selected && this.outboxes.get(file);
        previous?.abort();
        try {
            if (selected) {
                check(selected.key === key && await registry.deselect(selected), 'stale destination');
            } else {
                await registry.select(owner.publicKey, key, checkpoint);
            }
        } finally {
            this.mutations.delete(file);
            if (previous && this.outboxes.get(file) === previous) this.outboxes.delete(file);
            if (generation === this.generation && file.id === fileId && file.db === database &&
                this.loaded.has(file) && this.active(file)) {
                this.resumeOutbox(db, file, vaultId);
            }
        }
    }
    private changePeer(file: FileModel, target: { peer: Peer } | { device: Device; enabled: boolean }) {
        const enabled = 'device' in target && target.enabled;
        return this.changeVault(file, enabled ? 'add' : 'withdraw', async () => {
            const generation = this.generation;
            const installed = await devices();
            const device = 'device' in target ? target.device : installed.find(d => d.key === target.peer.key);
            check(device, 'device removed');
            const grant = await syncGrant(file, device);
            // A conflict dialog may still refer to an earlier pairing with this key.
            if ('peer' in target) check(target.peer.secret === grant.secret, 'stale pairing');
            const source = this.model.fileInfos.get(file.id)?.shareSource;
            if (enabled && source) check(source.owner === await ownerTag(device, source.id), 'not the source device');
            let selected: Peer | undefined;
            await update(file.id, (record, store) => {
                check(generation === this.generation && eligible(this.model, file) &&
                    installed.some(d => d.key === device.key && d.secret === device.secret), 'stale device');
                const existing = record.peers.find(p => p.key === device.key);
                if (enabled) {
                    check(this.model.fileInfos.get(file.id)?.shareSource === source, 'vault changed');
                    check(this.active(file) && clean(this.model, file), 'stale grant');
                    selected = enablePeer(record, store, grant);
                } else if (existing) {
                    check(existing.secret === grant.secret, 'invalid device');
                    if ('peer' in target) check(existing.grantId === target.peer.grantId, 'stale grant');
                    stopGrants(store, file.id, record, grant.scope, existing);
                    record.copyGrants = record.copyGrants?.filter(g => g.key !== device.key || !g.sync);
                }
            });
            return selected;
        });
    }
    keepLocal(file: FileModel, peer: Peer, expected: string) {
        return this.changeVault(file, { review: peer }, async () => {
            const generation = this.generation;
            const current = () => check(this.active(file) && generation === this.generation, 'changed');
            await vaultHost(this.model, file, peer, current, true).keepLocal(expected);
        });
    }
    resolve(file: FileModel, peer: Peer, expected: string, picks: ('local' | 'remote')[]) {
        return this.changeVault(file, { review: peer }, async () => {
            const generation = this.generation;
            const current = () => check(this.active(file) && generation === this.generation && clean(this.model, file), 'changed');
            const host = vaultHost(this.model, file, peer, current, true);
            const local = await host.read();
            check(local.head === expected && local.pending === peer.pendingHead, 'changed');
            const plan = await reviewPlan(this.model, file, peer, local, current, picks);
            current();
            const merged = await plan.apply();
            current();
            await host.install(local, merged);
        });
    }
    async request(invitation: string | undefined, name: string, events: {
        invite(text: string): void;
        current(): boolean;
        negotiating?(): void;
        retrying(): void;
        failed(reason?: PairFailure): void;
        compare(code: string): void;
        paired(device: Device): void;
    }) {
        const generation = this.generation;
        const valid = () => generation === this.generation && !this.stopped && this.config.enabled && !document.hidden &&
            navigator.onLine !== false && canPairDevice(this.model) && events.current();
        check(valid(), 'inactive');
        let installed: Device | undefined;
        const job = await pair(this.transport, await deviceIdentity(), 'device', this.config.network, invitation, {
            ...events, current: valid, role: 'browser', deviceName: selfName(),
            paired: async (peer, kind, proposed) => {
                const device = { ...peer, ...deviceNames(name, proposed), ...(kind ? { kind } : {}) };
                await addDevice(device, valid);
                installed = device;
            },
            complete: () => {
                if (installed && valid()) events.paired(installed);
                this.refresh();
            }
        });
        const stop = () => {
            if (this.cancelPairing === cancel) this.cancelPairing = undefined;
            job.stop();
        };
        const cancel = () => {
            stop();
            if (events.current()) events.failed('interrupted');
        };
        if (!valid()) cancel();
        else {
            this.cancelPairing?.();
            this.cancelPairing = cancel;
        }
        return { stop, accept: job.accept };
    }
    // Resume only previously staged history. Live peers never populate this
    // queue, and an empty queue must not open a publisher.
    private resumeOutbox(db: IDBDatabase, file: FileModel, vaultId: string) {
        if (this.outboxes.has(file)) return;
        const fileId = file.id, root = vaultRoot(file);
        const controller = new AbortController();
        const { signal } = controller;
        const current = () => check(!signal.aborted && this.active(file) && ownsVault(this.model, file) &&
            file.id === fileId && vaultRoot(file) === root, 'inactive outbox');
        this.outboxes.set(file, controller);
        observeOutbox(db, fileId, vaultId, signal, async key => {
            current();
            const peer = (await devices()).find(device => device.key === key);
            current();
            check(peer, 'unknown destination');
            const identity = await deviceIdentity();
            current();
            const publisher = await require('./revisions/publisher').browserRevisionPublisher(db, fileId,
                identity.publicKey, {
                    vaultId, identity, peer, signal, transport: this.transport, network: this.config.network
                }, current);
            current();
            await publisher.wake();
        });
    }
    private stopLink(link: Link) {
        const { file, peer } = link;
        const key = this.index(file, peer.key);
        if (this.links.get(key) !== link) return;
        this.links.delete(key);
        this.permissions.revoke(file.id, peer.key);
        clearTimeout(link.timer);
        void link.session?.close();
    }
    private connectPeer(file: FileModel, peer: Peer) {
        const key = this.index(file, peer.key);
        if (this.mutations.has(file) || peer.paused || peer.removed || this.links.has(key)) return;
        const link: Link = { file, peer, status: 'waiting' };
        this.links.set(key, link);
        void this.start(link);
    }
    private async start(link: Link) {
        const { file, peer } = link;
        const key = this.index(file, peer.key);
        const generation = this.generation;
        const current = () => this.links.get(key) === link && generation === this.generation && this.active(file);
        const guard = this.permissions.grant(file.id, peer.key, ['announce', 'send', 'receive', 'apply']);
        const verify = () => { check(!link.savingReview && current(), 'inactive'); guard('announce'); };
        const fail = () => {
            if (!current() || link.status === 'failed') return;
            this.permissions.revoke(file.id, peer.key);
            clearTimeout(link.timer);
            link.failures = (link.failures ?? 0) + 1;
            const delay = retryDelay(link.failures);
            link.retry = delay === undefined ? undefined : Date.now() + delay;
            link.status = 'failed';
            void link.session?.close();
            this.notify();
        };
        const watch = () => {
            clearTimeout(link.timer);
            link.timer = window.setTimeout(fail, 60000);
        };
        watch();
        try {
            const me = await deviceIdentity();
            const vault = await scope(file);
            // Do not reconnect using a grant cached before going offline.
            const record = await state(file.id);
            const activeGrant = ({ peers }: { peers: Peer[] }) => {
                const grant = peers.find(p => p.key === peer.key && p.secret === peer.secret);
                check(grant && !grant.paused && !grant.removed && (!grant.scope || grant.scope === vault) &&
                    grant.grantId === peer.grantId && (grant.grantId === undefined || isDigest(grant.grantId)), 'stale grant');
                return grant;
            };
            activeGrant(record);
            const device = (await devices()).find(d => d.key === peer.key);
            check(device && await grantSecret(vault, device.secret) === peer.secret, 'grant');
            // Headless accepts encrypted backups on the device catalog. It
            // never joins the per-vault editor room for the same share.
            if (device.kind === 'headless' && !peer.pending && record.copyGrants?.length) {
                const id = await offerId(device, vaultRoot(file));
                verify();
                if (record.copyGrants.some(g => g.key === peer.key && g.sync && g.id === id)) {
                    this.stopLink(link);
                    this.notify();
                    return;
                }
            }
            // Older records have no generation. Migrate only the exact active
            // grant after checking the unlocked root and the current pairing.
            if (!peer.scope || !peer.grantId) {
                const grantId = peer.grantId ?? nonce();
                await update(file.id, stored => {
                    verify();
                    const grant = activeGrant(stored);
                    grant.scope = vault;
                    grant.grantId = grantId;
                });
                peer.scope = vault;
                peer.grantId = grantId;
            }
            if (peer.confirmed && !peer.awaitingConsent) link.checkAfter = Date.now() + 10000;
            const config = await route(peer.secret, this.config.network, 'sync');
            verify();
            link.session = replicate({
                transport: this.transport, route: config, identity: me, vault, peer: peer.key,
                deviceName: selfName(), named: name => this.proposed(device, name, current),
                guard: action => { verify(); guard(action); },
                host: () => vaultHost(this.model, file, peer, verify),
                progress: status => {
                    verify();
                    link.status = status;
                    if (status === 'syncing') watch();
                    else {
                        clearTimeout(link.timer);
                        this.receiptVersions.set(file, (this.receiptVersions.get(file) ?? 0) + 1);
                        if (status === 'confirmed') {
                            link.failures = 0;
                            peer.confirmed = Date.now();
                            delete peer.awaitingConsent;
                        }
                        link.stamp = file.editSeq;
                    }
                    this.notify();
                },
                disconnected: fail
            });
        } catch { fail(); }
    }
    private pendingCheck(): GrantCheck | undefined {
        for (const [key, link] of this.links) {
            if (!link.checkAfter || link.checkAfter > Date.now() || link.status !== 'waiting' || !link.peer.scope) continue;
            link.checkAfter = Date.now() + 60000;
            return {
                key: link.peer.key, scope: link.peer.scope,
                current: () => this.links.get(key) === link && link.status === 'waiting' && this.active(link.file)
            };
        }
    }
    // Finish an interrupted import even while offline or when the settings
    // panel is closed. One check per open database, outside the network loop.
    private async recoverHistory(file: FileModel) {
        const { id: fileId, db: database } = file;
        this.checkedHistory.set(file, database);
        const { signal } = this.historyReads;
        const current = recoveryGuard(this.model, file, () => {
            check(!signal.aborted && this.config.enabled && !this.stopped &&
                file.db === database && file.id === fileId && eligible(this.model, file), 'inactive history');
        });
        const [db, vaultId] = await Promise.all([cacheDb(), scope(file)]);
        current();
        if (!await hasLocalVersions(db, fileId, vaultId, current)) return;
        await recoverStagedParents(db, { fileId, vaultId, current }, signal);
    }
    private tick = () => {
        if (!this.config.enabled || this.stopped) return;
        for (const file of new Set([...this.loaded, ...this.loading.keys()])) {
            if (!this.active(file)) this.detachVault(file);
        }
        const deliver = () => !document.hidden && navigator.onLine !== false && canPairDevice(this.model);
        // A catalog spans multiple vaults. Do not reopen a room against the
        // previous grant while a device or sharing removal is still committing.
        this.headless.tick(this.model, this.transport, this.config.network, () =>
            !this.withdrawals && !this.stopped && this.config.enabled && deliver() && canManageDevices(this.model) &&
            this.model.files.some(file => file.active && !file.demo));
        if (deliver()) this.removals.tick(this.transport, this.config.network, deliver, () => canManageDevices(this.model), this.pendingCheck(), (device, id) => {
            // Stop data channels immediately, keeping the signed receipt channel
            // open until the sender acknowledges durable delivery by leaving.
            if (id) {
                const file = this.model.files.get(id);
                if (file) this.detachVault(file);
            } else this.reset(false);
            this.disconnects.forEach(listener => listener(device, id));
            this.tick();
            this.notify();
        });
        for (const file of this.model.files) {
            if (document.hidden || this.mutations.has(file) || !clean(this.model, file)) continue;
            if (this.checkedHistory.get(file) !== file.db) {
                // An unavailable local copy must not block live editing. The
                // history panel can retry and report a persistent storage error.
                void this.recoverHistory(file).catch(() => this.notify());
            }
            if (!this.active(file)) continue;
            if (this.loaded.has(file)) {
                this.headless.savedVersion(file);
                for (const [key, link] of this.links) {
                    if (link.file !== file || link.status === 'review') continue;
                    if (link.retry && Date.now() >= link.retry) {
                        const replacement: Link = { file, peer: link.peer, status: 'waiting', failures: link.failures };
                        this.links.set(key, replacement);
                        void this.start(replacement);
                    } else if (link.status === 'confirmed' && link.stamp !== file.editSeq) {
                        link.session?.changed();
                    }
                }
                continue;
            }
            if (this.loading.has(file)) continue;
            const attempt = Symbol();
            this.loading.set(file, attempt);
            const current = () => this.loading.get(file) === attempt && this.active(file);
            void state(file.id).then(async record => {
                if (!current()) return;
                if (record.storageGrants?.length && ownsVault(this.model, file)) {
                    const [db, vaultId] = await Promise.all([cacheDb(), scope(file)]);
                    if (!current()) return;
                    if (record.storageGrants.some(g => g.scope === vaultId)) this.resumeOutbox(db, file, vaultId);
                }
                this.loaded.add(file);
                this.headless.track(file, record.copyGrants);
                for (const peer of record.peers) this.connectPeer(file, peer);
                this.notify();
            }).catch(() => this.notify()).finally(() => { if (this.loading.get(file) === attempt) this.loading.delete(file); });
        }
    };
    openedContentHash(file: FileModel) {
        return openedLocalHash(this.model, file);
    }
    observeLocalSaves() {
        return registerLocalSaves(this.model, {
            hasHistory: async file => {
                const database = file.db, id = file.id;
                const [db, vaultId] = await Promise.all([cacheDb(), scope(file)]);
                // A restored history exists before the first edit establishes
                // a local head. Preserve its exact baseline across link changes.
                return hasLocalVersions(db, id, vaultId, () => {
                    check(file.db === database && file.id === id && this.model.files.get(id) === file, 'local vault changed');
                });
            },
            prepare: async (file, bytes, validSave, source) => {
                const enabled = () => !this.stopped && this.config.enabled && allowed(this.model) &&
                    isWritableLocalVault(this.model, file, source) && ownsVault(this.model, file);
                if (file.created || !enabled()) return;
                const fileId = file.id, database = file.db;
                const current = () => {
                    validSave();
                    check(enabled() && file.id === fileId && file.db === database, 'local vault changed');
                };
                current();
                const [db, vaultId, opened] = await Promise.all([cacheDb(), scope(file), this.openedContentHash(file)]);
                current();
                return prepareLocalRevision({
                    db, fileId, vaultId, bytes, opened, author: deviceIdentity, current,
                    // A destination may have been configured after opening.
                    // Only a committed task needs an outbox observer.
                    onEnqueued: () => {
                        if (enabled() && this.active(file) && file.id === fileId && file.db === database &&
                            this.loaded.has(file)) this.resumeOutbox(db, file, vaultId);
                    }
                });
            }
        });
    }
    attach() {
        this.stopped = false;
        const suspend = () => { this.reset(); this.notify(); };
        const resume = () => {
            if (document.hidden) return suspend();
            this.headless.wake();
            this.tick();
        };
        const network = (navigator as Navigator & { connection?: EventTarget }).connection;
        const changed = () => {
            if (document.hidden || navigator.onLine === false) return;
            // A network switch can leave failed channels dormant without firing online.
            this.headless.wake(true);
            for (const link of this.links.values()) {
                if (link.status !== 'failed') continue;
                link.failures = 0;
                link.retry = Date.now();
            }
            this.tick();
        };
        network?.addEventListener('change', changed);
        const invalidate = () => { this.forgetTurn(); suspend(); };
        const unsubscribe = getSessionAccess(this.model).subscribeInvalidation(invalidate);
        let permitted = allowed(this.model);
        const policyChanged = () => {
            const next = allowed(this.model);
            if (permitted === next) return;
            permitted = next;
            if (!next) invalidate();
            else this.refresh();
        };
        this.model.settings.on('change', policyChanged);
        window.addEventListener('pagehide', invalidate);
        window.addEventListener('pageshow', resume);
        window.addEventListener('focus', resume);
        document.addEventListener('freeze', suspend);
        document.addEventListener('resume', resume);
        window.addEventListener('offline', suspend);
        window.addEventListener('online', resume);
        document.addEventListener('visibilitychange', resume);
        const timer = setInterval(this.tick, 2000);
        this.tick();
        return () => {
            this.stopped = true;
            this.forgetTurn();
            this.reset();
            clearInterval(timer);
            network?.removeEventListener('change', changed);
            unsubscribe();
            this.model.settings.off('change', policyChanged);
            window.removeEventListener('pagehide', invalidate);
            window.removeEventListener('pageshow', resume);
            window.removeEventListener('focus', resume);
            document.removeEventListener('freeze', suspend);
            document.removeEventListener('resume', resume);
            window.removeEventListener('offline', suspend);
            window.removeEventListener('online', resume);
            document.removeEventListener('visibilitychange', resume);
        };
    }
}
const installations = new WeakMap<AppModel, Runtime>();
export function runtime(model: AppModel) {
    if (!installations.has(model)) installations.set(model, new Runtime(model, browserTransport));
    return installations.get(model)!;
}
export function useMeshEnabled(model: AppModel) {
    const sync = runtime(model);
    const [, refresh] = useState(0);
    useEffect(() => sync.subscribe(() => refresh(n => n + 1)), [sync]);
    return sync.config.enabled;
}
export function useMesh(model: AppModel) {
    const sync = runtime(model);
    const enabled = useMeshEnabled(model);
    useEffect(() => {
        if (allowed(model) && getSessionAccess(model).state === 'open') rememberManagementVaults(model, enabled);
    });
    useEffect(() => {
        const changes = (event: StorageEvent) => {
            if (event.key === preference || !event.key) {
                sync.reloadPreferences();
            }
        };
        window.addEventListener('storage', changes);
        return () => window.removeEventListener('storage', changes);
    }, [sync]);
    useEffect(() => sync.observeLocalSaves(), [sync]);
    useEffect(() => enabled ? sync.attach() : undefined, [sync, enabled]);
    return enabled;
}
