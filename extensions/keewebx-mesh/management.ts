import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { encode, isDigest } from '@keewebx/crypto';
import { storageKey } from 'comp/settings/storage-namespace';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { vaultRoot } from 'app/vault-sync-host';

const key = storageKey('deviceSync.management.v1');

// This is a UI boundary inside one browser profile. Transfer permissions are
// checked separately against the decrypted root, pairing and live session.
type Profile = { vaults: Map<string, string | null>; raw: string | null };
const profiles = new WeakMap<AppModel, Profile | undefined>();

function load(model: AppModel): Profile | undefined {
    try {
        const raw = localStorage.getItem(key);
        // Earlier versions have only local file IDs. Bind each previously
        // remembered slot to its root on the first successful unlock.
        if (raw === null) return { vaults: new Map(model.fileInfos.map(info => [info.id, null])), raw };
        const pairs: unknown = JSON.parse(raw);
        if (Array.isArray(pairs) && pairs.every(item => Array.isArray(item) && item.length === 2 &&
            typeof item[0] === 'string' && (item[1] === null || isDigest(item[1])))) {
            return { vaults: new Map(pairs), raw };
        }
    } catch { /* No access to an unreadable profile. */ }
}

function profile(model: AppModel) {
    if (!profiles.has(model)) profiles.set(model, load(model));
    return profiles.get(model);
}

// Same-name imports can reuse a local ID. Scope the digest to the local
// slot so it cannot identify the same database across browser profiles.
function tag(file: FileModel) {
    return bytesToHex(sha256(encode('management', file.id, vaultRoot(file))));
}

export function hasManagementAccess(model: AppModel) {
    if (!model.fileInfos.length) return true;
    const stored = profile(model);
    if (!stored) return false;
    const remembered = model.fileInfos.some(info => stored.vaults.has(info.id));
    return model.files.some(file => {
        if (!file.active || file.demo || !model.fileInfos.get(file.id)) return false;
        const expected = stored.vaults.get(file.id);
        return !remembered || expected === null || (expected !== undefined && expected === tag(file));
    });
}

// Capture the profile before the first import. An unrelated vault opened
// while the originals are locked must not authorize itself across a reload.
export function rememberManagementVaults(model: AppModel, enabled: boolean) {
    const stored = profile(model);
    if (!enabled || !stored) return;
    const vaults = new Map([...stored.vaults].filter(([id]) => model.fileInfos.get(id)));
    if (hasManagementAccess(model)) {
        for (const file of model.files) {
            if (file.active && !file.demo && model.fileInfos.get(file.id)) vaults.set(file.id, tag(file));
        }
    }
    if (!vaults.size && stored.raw === null) return;
    const raw = JSON.stringify([...vaults]);
    if (raw === stored.raw) return;
    try {
        localStorage.setItem(key, raw);
        profiles.set(model, { vaults, raw });
    } catch { /* A failed write must not add a trusted vault. */ }
}
