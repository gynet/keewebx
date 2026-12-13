import { catalog, offerId, validName, type CatalogState, type Offer } from 'comp/device-sync/catalog';
import { check } from 'comp/device-sync/identity';
import type { Network, PairTransport } from 'comp/device-sync/transport';
import type { FileModel } from 'models/file-model';
import type { AppModel } from 'models/app-model';
import { canPairDevice, clean, eligible, ownsVault } from './host';
import { deviceIdentity, devices, saved, state, type Device } from './store';

export async function listShared(model: AppModel, peer: Device) {
    const files = new Map<string, FileModel>();
    const offers: Offer[] = [];
    const duplicates = new Set<string>();
    for (const file of model.files) {
        if (!eligible(model, file)) continue;
        const id = await offerId(peer, file.db.getDefaultGroup().uuid.id);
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
    for (const id of local.duplicates) matches.set(id, null);
    check(current(), 'inactive');
    return catalog(transport, me, network, device, {
        current, closed: hooks.closed,
        async list() {
            await verifyPeer();
            hooks.listing();
            const visible = await listShared(model, device);
            return visible.offers.filter(offer => visible.files.get(offer.id) === local.files.get(offer.id));
        },
        async read(offer) {
            await verifyPeer();
            const file = local.files.get(offer.id);
            check(file && clean(model, file), 'inactive');
            const { db, editSeq, syncDate } = file;
            const id = await offerId(device, db.getDefaultGroup().uuid.id);
            const allowed = async () => (await state(file.id)).copyGrants?.some(g => g.key === device.key && g.id === id) &&
                ownsVault(model, file);
            check(id === offer.id && await allowed() && current(), 'no longer shared');
            const snapshot = await saved(file.id);
            check(await allowed() && current() && clean(model, file) && file.db === db && file.editSeq === editSeq &&
                file.syncDate === syncDate && file.name.replace(/\.kdbx$/i, '') === offer.name, 'no longer shared');
            return snapshot;
        },
        changed: value => hooks.changed(value, matches),
        received(offer, bytes) {
            check(current() && !matches.has(offer.id) && !model.fileInfos.some(info => info.shareSource?.id === offer.id), 'already here');
            hooks.received(offer, bytes);
        }
    });
}
