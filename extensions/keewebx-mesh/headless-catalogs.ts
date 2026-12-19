import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import type { CatalogState, Offer } from '@keewebx/sync/catalog';
import { backoffDelay } from '@keewebx/sync/retry';
import { openCatalog } from './discovery';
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
    view?: CatalogSession;
}

// A catalog belongs to the unlocked app session. Mounting, collapsing or
// leaving the settings panel only changes who observes that session.
export class HeadlessCatalogs {
    private nodes = new Map<string, Node>();
    private observers = new Map<string, Observer>();
    private saved = new WeakMap<FileModel, { stamp: number; keys: Set<string> }>();
    private scan?: symbol;
    private nextScan = 0;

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
        const keys = new Set(grants?.map(grant => grant.key));
        this.saved.set(file, { stamp: file.editSeq, keys });
        for (const key of keys) if (this.nodes.get(key)?.listed) this.restart(key);
    }

    added(file: FileModel, key: string) {
        this.saved.get(file)?.keys.add(key);
        if (this.nodes.get(key)?.listed) this.restart(key);
    }

    savedVersion(file: FileModel) {
        const saved = this.saved.get(file);
        if (!saved || saved.stamp === file.editSeq) return;
        saved.stamp = file.editSeq;
        for (const key of saved.keys) if (this.nodes.get(key)?.listed) this.restart(key);
    }

    tick(model: AppModel, transport: PairTransport, network: Network, allowed: () => boolean) {
        if (!allowed()) return this.reset();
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
        let deadline: number | undefined;
        const current = () => node.stop === stop && allowed();
        const stop = () => {
            if (node.stop !== stop) return;
            node.stop = undefined;
            node.listed = false;
            node.view = undefined;
            clearTimeout(deadline);
            channel?.stop();
            this.observers.get(key)?.changed();
        };
        const retry = () => {
            if (node.stop !== stop) return;
            node.retryAt = Date.now() + backoffDelay(++node.failures);
            stop();
        };
        node.stop = stop;
        try {
            channel = await openCatalog(model, transport, network, device, {
                current,
                // An absent peer is normal. Only bound the wait once it is found.
                negotiating() {
                    if (current()) deadline ??= window.setTimeout(retry, network.requestRelay ? 75000 : 45000);
                },
                unreachable: retry,
                listing() { if (current()) node.listed = true; },
                changed: (state, matches) => {
                    if (!current() || !channel) return;
                    clearTimeout(deadline);
                    node.failures = 0;
                    node.view = { ...state, matches, channel };
                    this.observers.get(key)?.changed(node.view);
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
