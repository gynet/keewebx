import { useEffect, useState } from 'preact/hooks';
import { getSessionAccess } from 'comp/app/session-access';
import { storageKey } from 'comp/settings/storage-namespace';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { check, hash } from 'comp/device-sync/identity';
import { Permissions } from 'comp/device-sync/permissions';
import { Network, PairTransport, validateNetwork } from 'comp/device-sync/transport';
import { offerId, ownerTag, type ShareSource } from 'comp/device-sync/catalog';
import { exchange } from 'comp/device-sync/exchange';
import { pair, type PairFailure, route } from 'comp/device-sync/pairing';
import { connect, Session } from 'comp/device-sync/session';
import { allowed, canManageDevices, canPairDevice, clean, eligible, ownsVault, vaultHost, reviewPlan } from './host';
import { addDevice, Device, devices, removeDevice, deviceIdentity, Peer, grantSecret, state, stopGrant, update } from './store';
import type { ConnectionState } from './progress';
import { readPreferences } from './services';
import { RemovalDelivery, type GrantCheck, type Disconnected } from './removals';
import { scope, enablePeer, seedBase, sourceDevice, syncGrant } from './enrollment';
import { trystero } from './trystero';

const preference = storageKey('deviceSync.v1');
interface Link {
    file: FileModel;
    peer: Peer;
    status: ConnectionState;
    session?: Session;
    retry?: number;
    timer?: number;
    stamp?: number;
    checkAfter?: number;
    changed?(): void;
}
const preferences = () => readPreferences(() => localStorage.getItem(preference));

class Runtime {
    config = preferences();
    private removals = new RemovalDelivery();
    private permissions = new Permissions();
    private links = new Map<string, Link>();
    private generation = 0;
    private receiptVersions = new WeakMap<FileModel, number>();
    private disconnects = new Set<Disconnected>();
    onDisconnect(listener: Disconnected) {
        this.disconnects.add(listener);
        return () => { this.disconnects.delete(listener); };
    }
    private listeners = new Set<() => void>();
    private stopped = false;
    private loading = new Set<FileModel>();
    private loaded = new Set<FileModel>();
    private index(file: FileModel, key: string) { return file.id + '/' + key; }
    private notify() { this.listeners.forEach(listener => listener()); }
    constructor(private model: AppModel, readonly transport: PairTransport) {}
    subscribe(fn: () => void) {
        this.listeners.add(fn);
        return () => { this.listeners.delete(fn); };
    }
    subscribeSelection(read: () => void) {
        let version = this.generation;
        return this.subscribe(() => {
            if (version === this.generation) return;
            version = this.generation;
            read();
        });
    }
    status(file: FileModel, peer: Pick<Peer, 'key'>) { return this.links.get(this.index(file, peer.key))?.status; }
    receiptVersion(file: FileModel) {
        return this.generation + '/' + (this.receiptVersions.get(file) ?? 0);
    }
    configure(enabled: boolean, network: Network) {
        check(!enabled || allowed(this.model), 'disabled by policy');
        const next = { enabled, network: validateNetwork(network) };
        this.reset();
        this.config = { ...next, enabled: false };
        localStorage.setItem(preference, JSON.stringify(next));
        this.config = next;
        this.tick();
        this.notify();
    }
    active(file: FileModel) {
        return !this.stopped && this.config.enabled && !document.hidden && navigator.onLine !== false &&
            eligible(this.model, file);
    }
    private reset(resetNotices = true) {
        this.generation++;
        this.permissions.suspend();
        if (resetNotices) this.removals.reset();
        for (const link of this.links.values()) {
            clearTimeout(link.timer);
            void link.session?.close();
        }
        this.links.clear();
        this.loaded.clear();
        this.loading.clear();
    }
    refresh() {
        this.reset();
        this.tick();
        this.notify();
    }
    async revoke(device: Device) {
        this.reset();
        try { await removeDevice(device); } finally { this.refresh(); }
    }
    catalogVersion() { return this.generation; }
    async allowCopy(file: FileModel, device: Device, enabled: boolean) {
        const version = this.catalogVersion();
        const root = file.db.getDefaultGroup().uuid.id;
        const id = await offerId(device, root);
        const grant = await syncGrant(file, device);
        const installed = await devices();
        let selected: Peer | undefined;
        await update(file.id, (record, store) => {
            check(version === this.catalogVersion() && eligible(this.model, file) &&
                file.db.getDefaultGroup().uuid.id === root &&
                installed.some(d => d.key === device.key && d.secret === device.secret), 'stale device');
            const grants = (record.copyGrants || []).filter(g => g.key !== device.key);
            if (enabled) {
                check(ownsVault(this.model, file) && this.active(file) && clean(this.model, file), 'inactive');
                grants.push({ key: device.key, id, sync: true });
                selected = enablePeer(record, store, grant);
            } else if (record.copyGrants?.some(g => g.key === device.key && g.sync && g.id === id)) {
                const peer = record.peers.find(p => p.key === device.key && p.secret === grant.secret);
                if (peer) stopGrant(store, peer, grant.scope);
            }
            record.copyGrants = grants;
        });
        if (!enabled) {
            this.refresh();
            return;
        }
        // Do not restart a catalog ICE negotiation to open the separate sync channel.
        if (selected && version === this.catalogVersion() && this.active(file)) this.connectPeer(file, selected);
        this.receiptVersions.set(file, (this.receiptVersions.get(file) ?? 0) + 1);
        this.notify();
    }
    // Called only for a newly received file, after a successful user unlock.
    // Never re-enable a paused/removed grant merely by reopening a stored copy.
    async acceptCopy(file: FileModel, source: ShareSource, bytes: ArrayBuffer) {
        const access = getSessionAccess(this.model), epoch = access.epoch;
        const root = file.db.getDefaultGroup().uuid.id;
        const device = await sourceDevice(source, root, await devices());
        const grant = await syncGrant(file, device);
        const head = await hash(bytes);
        const current = () => {
            const info = this.model.fileInfos.get(file.id);
            check(access.isCurrent(epoch) && this.config.enabled && eligible(this.model, file) &&
                file.db.getDefaultGroup().uuid.id === root && info?.shareSource?.id === source.id &&
                info.shareSource.owner === source.owner, 'stale import');
        };
        const installed = await devices();
        check(installed.some(d => d.key === device.key && d.secret === device.secret), 'stale pairing');
        await update(file.id, (record, store) => {
            current();
            check(!record.peers.length && !record.copyGrants?.length, 'existing selection');
            seedBase(enablePeer(record, store, grant), bytes, head);
        }, bytes, undefined, current);
        this.refresh();
    }
    async pauseVault(file: FileModel) {
        const access = getSessionAccess(this.model), epoch = access.epoch;
        const current = () => access.state === 'open' && access.isCurrent(epoch) &&
            this.model.files.get(file.id) === file && file.active;
        check(current(), 'inactive');
        this.reset();
        try {
            const vault = await scope(file);
            await update(file.id, (record, store) => {
                check(current(), 'inactive');
                for (const peer of record.peers) stopGrant(store, peer, vault);
                delete record.copyGrants;
            });
        } finally { this.refresh(); }
    }
    async pause(file: FileModel, peer: Peer) {
        const device = (await devices()).find(d => d.key === peer.key);
        check(device, 'device removed');
        await this.share(file, device, false);
    }
    async share(file: FileModel, device: Device, enabled: boolean) {
        this.reset();
        const generation = this.generation;
        const grant = await syncGrant(file, device);
        const source = this.model.fileInfos.get(file.id)?.shareSource;
        if (enabled && source) check(source.owner === await ownerTag(device, source.id), 'not the source device');
        const installed = await devices();
        await update(file.id, (record, store) => {
            check(generation === this.generation && eligible(this.model, file) &&
                installed.some(d => d.key === device.key && d.secret === device.secret), 'stale device');
            const existing = record.peers.find(p => p.key === device.key);
            if (enabled) {
                check(this.model.fileInfos.get(file.id)?.shareSource === source, 'vault changed');
                check(this.active(file) && clean(this.model, file), 'stale grant');
                enablePeer(record, store, grant);
            } else if (existing) {
                check(existing.secret === grant.secret, 'invalid device');
                stopGrant(store, existing, grant.scope);
                record.copyGrants = record.copyGrants?.filter(g => g.key !== device.key || !g.sync);
            }
        });
        this.refresh();
    }
    async keepLocal(file: FileModel, peer: Peer, expected: string) {
        this.reset();
        const generation = this.generation;
        const current = () => check(this.active(file) && generation === this.generation, 'changed');
        try {
            await vaultHost(this.model, file, peer, current, true).keepLocal(expected);
        } finally { this.refresh(); }
    }
    async resolve(file: FileModel, peer: Peer, expected: string, picks: ('local' | 'remote')[]) {
        this.reset();
        const generation = this.generation;
        const current = () => check(this.active(file) && generation === this.generation && clean(this.model, file), 'changed');
        const host = vaultHost(this.model, file, peer, current, true);
        try {
            const local = await host.read();
            check(local.head === expected && local.pending === peer.pendingHead, 'changed');
            const plan = await reviewPlan(file, peer, local, picks);
            current();
            const merged = await plan.apply();
            current();
            await host.install(local, merged);
        } finally { this.refresh(); }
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
            canPairDevice(this.model) && events.current();
        check(valid(), 'inactive');
        let installed: Device | undefined;
        return pair(this.transport, await deviceIdentity(), 'device', this.config.network, invitation, {
            ...events, current: valid,
            paired: async peer => {
                const device = { ...peer, name: name.trim().slice(0, 50) };
                await addDevice(device, valid);
                installed = device;
            },
            complete: () => {
                if (installed && valid()) events.paired(installed);
                this.refresh();
            }
        });
    }
    private connectPeer(file: FileModel, peer: Peer) {
        const key = this.index(file, peer.key);
        if (peer.paused || this.links.has(key)) return;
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
        const verify = () => { check(current(), 'inactive'); guard('announce'); };
        const fail = () => {
            if (!current() || link.retry) return;
            this.permissions.revoke(file.id, peer.key);
            clearTimeout(link.timer);
            link.retry = Date.now() + 3000 + Math.random() * 2000;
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
            const device = (await devices()).find(d => d.key === peer.key);
            check(device && await grantSecret(vault, device.secret) === peer.secret, 'grant');
            // Older grants predate removal notices. Bind the scope while this
            // exact vault is open, never by inspecting a locked database.
            if (!peer.scope) {
                await update(file.id, record => {
                    verify();
                    const grant = record.peers.find(p => p.key === peer.key && p.secret === peer.secret);
                    check(grant && !grant.paused, 'stale grant');
                    grant.scope = vault;
                });
                peer.scope = vault;
            }
            if (peer.confirmed && !peer.awaitingConsent) link.checkAfter = Date.now() + 10000;
            const config = await route(peer.secret, this.config.network, 'sync');
            verify();
            const first = me.publicKey < peer.key;
            let round: ReturnType<typeof exchange> | undefined;
            const begin = async () => {
                verify();
                if (round || link.status === 'review') return;
                link.status = 'syncing';
                watch();
                this.notify();
                round = exchange(first, vaultHost(this.model, file, peer, verify), guard, link.session!.send, status => {
                    verify();
                    clearTimeout(link.timer);
                    this.receiptVersions.set(file, (this.receiptVersions.get(file) ?? 0) + 1);
                    if (status === 'confirmed') {
                        peer.confirmed = Date.now();
                        delete peer.awaitingConsent;
                    }
                    link.status = status;
                    link.stamp = file.editSeq;
                    round = undefined;
                    this.notify();
                });
                await round.start();
            };
            link.session = connect(this.transport, config, me, vault, peer.key, {
                check: verify, closed: fail,
                ready: async () => {
                    link.changed = () => {
                        if (round || link.status !== 'confirmed') return;
                        link.stamp = file.editSeq;
                        if (first) void begin().catch(fail);
                        else {
                            link.status = 'syncing';
                            this.notify();
                            watch();
                            void link.session!.send(['changed']).catch(fail);
                        }
                    };
                    await begin();
                },
                async message(fields, bytes) {
                    if (first && fields.length === 1 && fields[0] === 'changed' && !bytes) return begin();
                    if (!round && !first) await begin();
                    check(round, 'unexpected frame');
                    await round.receive(fields, bytes);
                }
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
    private tick = () => {
        if (!this.config.enabled || this.stopped) return;
        if ([...this.loaded, ...this.loading].some(file => !this.active(file))) this.reset();
        const deliver = () => !document.hidden && navigator.onLine !== false && canPairDevice(this.model);
        if (deliver()) this.removals.tick(this.transport, this.config.network, deliver, () => canManageDevices(this.model), this.pendingCheck(), (device, id) => {
            // Stop data channels immediately, keeping the signed receipt channel
            // open until the sender acknowledges durable delivery by leaving.
            this.reset(false);
            this.disconnects.forEach(listener => listener(device, id));
            this.tick();
            this.notify();
        });
        for (const file of this.model.files) {
            if (!this.active(file) || !clean(this.model, file)) continue;
            if (this.loaded.has(file)) {
                for (const [key, link] of this.links) {
                    if (link.file !== file || link.status === 'review') continue;
                    if (link.retry && Date.now() >= link.retry) {
                        const replacement: Link = { file, peer: link.peer, status: 'waiting' };
                        this.links.set(key, replacement);
                        void this.start(replacement);
                    } else if (!link.retry && link.stamp !== file.editSeq) link.changed?.();
                }
                continue;
            }
            if (this.loading.has(file)) continue;
            this.loading.add(file);
            const generation = this.generation;
            void state(file.id).then(record => {
                if (generation !== this.generation || !this.active(file)) return;
                this.loaded.add(file);
                for (const peer of record.peers) this.connectPeer(file, peer);
                this.notify();
            }).catch(() => this.notify()).finally(() => { if (generation === this.generation) this.loading.delete(file); });
        }
    };
    attach() {
        this.stopped = false;
        const suspend = () => { this.reset(); this.notify(); };
        const resume = () => { if (document.hidden) suspend(); else this.tick(); };
        const changes = (event: StorageEvent) => {
            if (event.key === preference || !event.key) { this.config = preferences(); this.refresh(); }
        };
        const unsubscribe = getSessionAccess(this.model).subscribeInvalidation(suspend);
        window.addEventListener('pagehide', suspend);
        window.addEventListener('pageshow', resume);
        window.addEventListener('offline', suspend);
        window.addEventListener('online', resume);
        window.addEventListener('storage', changes);
        document.addEventListener('visibilitychange', resume);
        const timer = setInterval(this.tick, 2000);
        this.tick();
        return () => {
            this.stopped = true;
            this.reset();
            clearInterval(timer);
            unsubscribe();
            window.removeEventListener('pagehide', suspend);
            window.removeEventListener('pageshow', resume);
            window.removeEventListener('offline', suspend);
            window.removeEventListener('online', resume);
            window.removeEventListener('storage', changes);
            document.removeEventListener('visibilitychange', resume);
        };
    }
}
const installations = new WeakMap<AppModel, Runtime>();
export function runtime(model: AppModel) {
    if (!installations.has(model)) installations.set(model, new Runtime(model, trystero));
    return installations.get(model)!;
}
export function useDeviceSyncEnabled(model: AppModel) {
    const sync = runtime(model);
    const [, refresh] = useState(0);
    useEffect(() => sync.subscribe(() => refresh(n => n + 1)), [sync]);
    return sync.config.enabled;
}
export function useDeviceSync(model: AppModel) {
    useEffect(() => runtime(model).attach(), [model]);
}
