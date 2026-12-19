import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import type { CatalogState, Offer } from '@keewebx/sync/catalog';
import { backoffDelay } from '@keewebx/sync/retry';
import { openCatalog } from './discovery';
import type { Presence } from './member-state';
import { devices, type Device, type VaultState } from './store';

type Channel = Awaited<ReturnType<typeof openCatalog>>;
export type CatalogSession = CatalogState & { matches: Map<string, FileModel | null>; channel: Channel };
interface Observer {
    changed(view?: CatalogSession): void;
    received(offer: Offer, bytes: ArrayBuffer): void;
}
interface Node {
    device: Device;
    failures: number;
    retryAt: number;
    stop?: () => void;
    listed?: boolean;
    negotiating?: boolean;
    seen?: number;
    refresh?: (id: string) => void;
    view?: CatalogSession;
}

interface Confirmation {
    database: FileModel['db'];
    stamp: number;
    head: string;
}

const staleAfter = 35_000;

// A catalog belongs to the unlocked app session. Mounting, collapsing or
// leaving the settings panel only changes who observes that session.
export class HeadlessCatalogs {
    private nodes = new Map<string, Node>();
    private observers = new Map<string, Observer>();
    private saved = new WeakMap<FileModel, { stamp: number; keys: Map<string, string> }>();
    private receipts = new WeakMap<FileModel, Map<string, Confirmation>>();
    private scan?: symbol;
    private nextScan = 0;
    private lastTick?: number;

    constructor(private notify: () => void,
        private named: (device: Device, name: string, current: () => boolean) => Promise<void>) {}

    rename(name: string) {
        for (const node of this.nodes.values()) void node.view?.channel.rename(name).catch(() => {});
    }

    status(key: string): Presence {
        const node = this.nodes.get(key);
        if (node?.view?.ready && node.seen !== undefined && Date.now() - node.seen < staleAfter) return 'online';
        return node?.negotiating ? 'connecting' : 'disconnected';
    }

    confirmed(key: string, file: FileModel, head: string): boolean {
        const receipt = this.receipts.get(file)?.get(key);
        return !!head && receipt?.head === head && receipt.database === file.db && receipt.stamp === file.editSeq;
    }

    wake(networkChanged = false) {
        for (const node of this.nodes.values()) {
            if (node.view?.ready) node.view.channel.probe();
            else if (networkChanged) this.restart(node.device.key);
        }
    }

    observe(device: Device, observer: Observer) {
        const { key } = device;
        this.observers.set(key, observer);
        observer.changed(this.nodes.get(key)?.view);
        return () => {
            if (this.observers.get(key) !== observer) return;
            this.observers.delete(key);
            // A queued import belongs to the panel that requested it.
            if (this.nodes.get(key)?.view?.requested) this.restart(key);
        };
    }

    reset() {
        this.scan = undefined;
        this.nextScan = 0;
        this.lastTick = undefined;
        for (const node of this.nodes.values()) node.stop?.();
        this.nodes.clear();
    }

    relabel(key: string) {
        this.scan = undefined;
        this.nextScan = 0;
        this.nodes.get(key)?.stop?.();
        this.nodes.delete(key);
    }

    restart(key: string) {
        const node = this.nodes.get(key);
        if (!node) return;
        node.stop?.();
        node.retryAt = 0;
    }

    // Save notifications only wake a previously authorized listing. The
    // catalog still checks the actual pairing, root and grant at each read.
    track(file: FileModel, grants: VaultState['copyGrants']) {
        const keys = new Map(grants?.map(grant => [grant.key, grant.id]));
        this.saved.set(file, { stamp: file.editSeq, keys });
        for (const [key, id] of keys) this.nodes.get(key)?.refresh?.(id);
    }

    added(file: FileModel, key: string, id: string) {
        this.receipts.get(file)?.delete(key);
        this.saved.get(file)?.keys.set(key, id);
        this.nodes.get(key)?.refresh?.(id);
    }

    savedVersion(file: FileModel) {
        const saved = this.saved.get(file);
        if (!saved || saved.stamp === file.editSeq) return;
        saved.stamp = file.editSeq;
        for (const [key, id] of saved.keys) this.nodes.get(key)?.refresh?.(id);
    }

    tick(model: AppModel, transport: PairTransport, network: Network, allowed: () => boolean) {
        if (!allowed()) return this.reset();
        if (this.lastTick !== undefined && Date.now() - this.lastTick > staleAfter) this.wake(true);
        this.lastTick = Date.now();
        const connect = () => {
            for (const node of this.nodes.values()) {
                if (!node.stop && node.retryAt <= Date.now()) void this.open(node, model, transport, network, allowed);
            }
        };
        if (this.nextScan <= Date.now() && !this.scan) {
            const scan = this.scan = Symbol();
            void devices().then(list => {
                if (this.scan !== scan || !allowed()) return;
                for (const device of list) {
                    if (device.kind === 'headless' && !this.nodes.has(device.key)) {
                        this.nodes.set(device.key, { device, failures: 0, retryAt: 0 });
                    }
                }
                this.nextScan = Infinity;
                connect();
            }).catch(() => {
                if (this.scan === scan) this.nextScan = Date.now() + 5000;
            }).finally(() => { if (this.scan === scan) this.scan = undefined; });
        }
        connect();
    }

    private async open(node: Node, model: AppModel, transport: PairTransport, network: Network, allowed: () => boolean) {
        const { device } = node;
        const { key } = device;
        let channel: Channel | undefined;
        const queued = new Set<string>();
        let deadline: number | undefined;
        const current = () => node.stop === stop && allowed();
        const stop = () => {
            if (node.stop !== stop) return;
            node.stop = undefined;
            node.listed = false;
            node.negotiating = false;
            node.refresh = undefined;
            node.seen = undefined;
            node.view = undefined;
            clearTimeout(deadline);
            channel?.stop();
            this.observers.get(key)?.changed();
            this.notify();
        };
        const retry = () => {
            if (node.stop !== stop) return;
            node.retryAt = Date.now() + backoffDelay(++node.failures);
            stop();
        };
        node.stop = stop;
        const refresh = node.refresh = (id: string) => {
            if (!current() || !node.listed) return;
            if (!node.view?.ready && channel?.refresh) queued.add(id);
            else if (channel?.streaming) void channel.refresh(id).catch(retry);
            else this.restart(key);
        };
        try {
            channel = await openCatalog(model, transport, network, device, {
                current,
                // An absent peer is normal. Only bound the wait once it is found.
                negotiating: () => {
                    if (!current() || deadline !== undefined) return;
                    deadline = window.setTimeout(retry, network.requestRelay ? 75000 : 45000);
                    node.negotiating = true;
                    this.notify();
                },
                unreachable: retry,
                named: name => this.named(device, name, current),
                listing() { if (current()) node.listed = true; },
                heartbeat: event => {
                    if (!current()) return;
                    if (event === 'ack') {
                        const wasOnline = this.status(key) === 'online';
                        node.seen = Date.now();
                        if (!wasOnline) this.notify();
                    } else if (event === 'sleep_gap') this.notify();
                },
                stored: (file, head) => {
                    if (!current()) return;
                    const receipts = this.receipts.get(file) ?? new Map<string, Confirmation>();
                    receipts.set(key, { database: file.db, stamp: file.editSeq, head });
                    this.receipts.set(file, receipts);
                    this.notify();
                },
                changed: (state, matches) => {
                    if (!current() || !channel) return;
                    if (state.ready && !node.view?.ready) {
                        clearTimeout(deadline);
                        node.negotiating = false;
                        node.seen = Date.now();
                        node.failures = 0;
                    }
                    node.view = { ...state, matches, channel };
                    this.observers.get(key)?.changed(node.view);
                    this.notify();
                    if (state.ready) {
                        for (const id of queued) refresh(id);
                        queued.clear();
                    }
                },
                received: (offer, bytes) => {
                    if (current()) this.observers.get(key)?.received(offer, bytes);
                },
                closed: retry
            });
            if (!current()) channel.stop();
        } catch { retry(); }
    }
}
