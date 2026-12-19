import { vaultRoot } from 'app/vault-sync-host';
import { seedBase, syncGrant } from './enrollment';
import { catalog, offerId, validName, type CatalogState, type HeartbeatEvent, type Offer } from '@keewebx/sync/catalog';
import { check } from '@keewebx/crypto';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import type { FileModel } from 'models/file-model';
import type { AppModel } from 'models/app-model';
import { canPairDevice, clean, eligible, ownsVault, readSharedCopy } from './host';
import { deviceIdentity, devices, state, update, type Device } from './store';
import { selfName } from './device-name';

export async function listShared(model: AppModel, peer: Device) {
    const files = new Map<string, FileModel>();
    const offers: Offer[] = [];
    const duplicates = new Set<string>();
    for (const file of model.files) {
        if (!eligible(model, file)) continue;
        const id = await offerId(peer, vaultRoot(file));
        if (files.has(id)) duplicates.add(id);
        files.set(id, file);
        if (!ownsVault(model, file) || !clean(model, file) || !(await state(file.id)).copyGrants?.some(g => g.key === peer.key && g.id === id)) continue;
        const name = file.name.replace(/\.kdbx$/i, '');
        if (validName(name)) offers.push({ id, name });
    }
    // A duplicated database may have diverged. Never pick one by display order.
    return { files, offers: offers.filter(offer => !duplicates.has(offer.id)), duplicates };
}

export async function openCatalog(model: AppModel, transport: PairTransport, network: Network, device: Device, hooks: {
    current(): boolean;
    negotiating?(): void;
    unreachable?(): void;
    heartbeat?(event: HeartbeatEvent): void;
    named?(name: string): Promise<void>;
    stored?(file: FileModel, head: string): void;
    listing(): void;
    changed(state: CatalogState, matches: Map<string, FileModel | null>): void;
    received(offer: Offer, bytes: ArrayBuffer): void;
    closed(): void;
}) {
    const current = () => hooks.current() && canPairDevice(model);
    const verifyPeer = async () => {
        const list = await devices();
        check(current() && list.some(d => d.key === device.key && d.secret === device.secret), 'removed');
    };
    await verifyPeer();
    const me = await deviceIdentity();
    const local = await listShared(model, device);
    const matches = new Map<string, FileModel | null>(local.files);
    const sent = new Map<string, { file: FileModel; head: string; validate(): void }>();
    for (const id of local.duplicates) matches.set(id, null);
    check(current(), 'inactive');
    return catalog(transport, me, network, device, {
        current, closed: hooks.closed,
        deviceName: selfName(), named: hooks.named,
        negotiating: hooks.negotiating, unreachable: hooks.unreachable,
        heartbeat: hooks.heartbeat,
        stored: hooks.stored && ((offer, head) => {
            const copy = sent.get(offer.id);
            sent.delete(offer.id);
            if (!copy || copy.head !== head || !current()) return;
            // An edit, relock or grant change can overtake the remote write.
            try { copy.validate(); } catch { return; }
            hooks.stored?.(copy.file, head);
        }),
        async list() {
            await verifyPeer();
            hooks.listing();
            const visible = await listShared(model, device);
            if (hooks.stored) {
                // An unlocked vault can join a running Headless session.
                for (const { id } of visible.offers) {
                    if (!local.files.has(id)) local.files.set(id, visible.files.get(id)!);
                }
            }
            return visible.offers.filter(offer => visible.files.get(offer.id) === local.files.get(offer.id));
        },
        async read(offer) {
            await verifyPeer();
            const file = local.files.get(offer.id);
            check(file && clean(model, file), 'inactive');
            const { bytes: snapshot, head, validate } = await readSharedCopy(model, file, () => {
                check(current() && ownsVault(model, file) && file.name.replace(/\.kdbx$/i, '') === offer.name, 'no longer shared');
            });
            const id = await offerId(device, vaultRoot(file));
            const grant = await syncGrant(file, device);
            // Pin the exact bytes that leave the owner, even if the owner
            // edits again before the other device gets around to unlocking.
            await update(file.id, record => {
                validate();
                const permission = record.copyGrants?.find(g => g.key === device.key && g.id === id);
                check(permission && id === offer.id, 'no longer shared');
                if (!permission.sync) return;
                const peer = record.peers.find(p => p.key === device.key && p.secret === grant.secret);
                check(peer, 'not selected');
                seedBase(peer, snapshot, head);
            }, snapshot, undefined, validate);
            validate();
            if (hooks.stored) sent.set(id, { file, head, validate });
            return snapshot;
        },
        changed: value => hooks.changed(value, matches),
        received(offer, bytes) {
            check(current() && !matches.has(offer.id) && !model.fileInfos.some(info => info.shareSource?.id === offer.id), 'already here');
            hooks.received(offer, bytes);
        }
    });
}
