import { browserAdmissions } from './network/pending';
import { existingRegistry } from './network/registry';
import { cacheDb, deviceIdentity, hasDeviceProfile } from './store';

export interface CatalogView {
    catalog?: {
        admin: boolean;
        editors: string[];
        local: string;
    };
    pending: { id: string; peer: string; expiry: number }[];
}

// Opening the panel is local. A paired device may never have joined a
// catalog, and a joining editor may have a pending step but no catalog yet.
export async function catalogView(current: () => void): Promise<CatalogView> {
    if (!await hasDeviceProfile()) return { pending: [] };
    current();
    const db = await cacheDb();
    const network = await existingRegistry(db, current);
    try {
        const local = network?.deviceId ?? (await deviceIdentity()).publicKey;
        current();
        const attempts = browserAdmissions(db, local, current);
        const result: CatalogView = { pending: [] };
        for (const id of await attempts.pending()) {
            const { pending } = await attempts.approved(id);
            result.pending.push({ id, peer: pending.peer.key, expiry: pending.expiry });
        }
        if (network) {
            const { adminKey, members } = network.roster.list;
            result.catalog = {
                local, admin: local === adminKey,
                editors: members.filter(item => item.role === 'member').map(item => item.deviceId)
            };
        }
        current();
        return result;
    } finally { network?.close(); }
}
