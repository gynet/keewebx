import { deviceKey, discardLegacyVisibility, revokeUploads, vaultStateKey, type StorageGrant } from './records';
import { conflictCopies } from './revisions/conflict-copies';
import { Storage } from 'storage';
import { check, generateIdentity, identity, Identity, isDigest, nonce, hash, encode } from '@keewebx/crypto';
import type { Pair } from '@keewebx/p2p/pairing';
import { sameBytes } from 'comp/app/vault-merge';

export interface Peer extends Pair {
    name: string;
    paused?: boolean;
    removed?: boolean;
    awaitingConsent?: boolean;
    scope?: string;
    // Local only. A new authorization can reuse the same pairing and vault
    // secret, but never inherits the previous authorization's in-flight work.
    grantId?: string;
    confirmed?: number;
    head?: string;
    base?: ArrayBuffer;
    pending?: ArrayBuffer;
    conflictBase?: string;
    pendingHead?: string;
    resolved?: { head: string; replaces: string };
}
export interface VaultState {
    peers: Peer[];
    // Explicit permission to send encrypted history. Pairing, catalog access
    // and live two-way sync never create or imply a storage grant.
    storageGrants?: StorageGrant[];
    // Legacy visibleTo records granted name discovery only. Never migrate them
    // into copy grants, even if both the pairing and root still match.
    // Older copy-only permissions must never silently enable two-way writes.
    copyGrants?: { key: string; id: string; sync?: true }[];
    previous?: ArrayBuffer;
}

export async function cacheDb() {
    const io = Storage.cache.io!;
    await new Promise<void>((resolve, reject) => io.initDb(err => err ? reject(err) : resolve()));
    return io.db!;
}

export async function openConflictCopies(fileId: string, vaultId: string, current: () => void) {
    current();
    const db = await cacheDb();
    current();
    return conflictCopies(db, fileId, vaultId, current);
}

async function transaction<T>(key: IDBValidKey, update?: (value: T, store: IDBObjectStore) => void,
    expected?: { id: string; bytes: ArrayBuffer; validate?: () => void }): Promise<T> {
    const db = await cacheDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(['files'], update ? 'readwrite' : 'readonly', { durability: 'strict' });
        const store = tx.objectStore('files');
        const current = expected && store.get(expected.id);
        const req = store.get(key);
        let failure: unknown;
        req.onsuccess = () => {
            try {
                if (expected) check(current?.result instanceof ArrayBuffer &&
                    sameBytes(new Uint8Array(current.result), new Uint8Array(expected.bytes)), 'changed on disk');
                update?.(req.result, store);
                if (expected?.validate) {
                    // Recheck the lease after IndexedDB processed the writes, while
                    // they can still be aborted together.
                    store.getKey(expected.id).onsuccess = () => {
                        try { expected.validate!(); } catch (e) { failure = e; tx.abort(); }
                    };
                }
            } catch (e) { failure = e; tx.abort(); }
        };
        tx.onabort = () => reject(failure || tx.error || Error('storage'));
        tx.oncomplete = () => resolve(req.result);
    });
}

let activeIdentity: Promise<Identity> | undefined;
export function deviceIdentity() {
    if (!activeIdentity) activeIdentity = (async () => {
        const key = deviceKey();
        if (!await transaction<CryptoKeyPair>(key)) {
            const keys = await generateIdentity();
            await transaction<CryptoKeyPair>(key, (existing, store) => { if (!existing) store.add(keys, key); });
        }
        return identity(await transaction<CryptoKeyPair>(key));
    })().catch(error => { activeIdentity = undefined; throw error; });
    return activeIdentity;
}

export async function state(id: string): Promise<VaultState> {
    return await transaction<VaultState>(vaultStateKey(id)) || { peers: [] };
}
export async function saved(id: string) {
    const bytes = await transaction<ArrayBuffer>(id);
    check(bytes instanceof ArrayBuffer && bytes.byteLength, 'not saved');
    return bytes;
}
export async function update(id: string, edit: (record: VaultState, store: IDBObjectStore) => void, expected?: ArrayBuffer, next?: ArrayBuffer, validate?: () => void) {
    const key = vaultStateKey(id);
    await transaction<VaultState>(key, (record = { peers: [] }, store) => {
        discardLegacyVisibility(record);
        edit(record, store);
        if (next && expected) {
            record.previous = expected;
            store.put(next, id);
        }
        if (!record.peers.length && !record.copyGrants?.length && !record.storageGrants?.length) store.delete(key);
        else store.put(record, key);
    }, expected && { id, bytes: expected, validate });
}

export interface Device extends Pair { name: string; }
const devicesKey = ['device-sync-devices', 1];
export const devices = async (): Promise<Device[]> => await transaction<Device[]>(devicesKey) || [];

export async function addDevice(device: Device, current: () => boolean) {
    await transaction<Device[]>(devicesKey, (list = [], store) => {
        check(current() && !list.some(d => d.key === device.key), 'invalid pairing');
        store.delete(removalRange(device.key));
        store.put([...list, device], devicesKey);
    });
}

// A one-way notification address is scoped to this pairing and recipient.
// Once unpaired, it cannot derive the old sync, catalog or reverse address.
export const inbox = (device: Device, recipient: string) => hash(encode('inbox', device.secret, recipient).buffer);

export async function removeDevice(device: Device, current: () => boolean) {
    const address = await inbox(device, device.key);
    await withdraw(device, '', current, address);
}

// An empty scope means unpair. The inbound path never queues a reply notice
// and never touches the KDBX record. Check the pairing again inside the write.
export async function withdraw(device: Device, scope: string, current: () => boolean, outgoing?: string) {
    const secret = scope && await grantSecret(scope, device.secret);
    let fileId: string | undefined;
    const { key } = device;
    await transaction<Device[]>(devicesKey, (list = [], store) => {
        check(current() && list.some(d => d.key === key && d.secret === device.secret), 'stale pairing');
        if (!scope) {
            store.put(list.filter(d => d.key !== key), devicesKey);
            store.delete(removalRange(key));
            if (outgoing) enqueue(store, key, '', outgoing);
        }
        const req = store.openCursor(IDBKeyRange.bound(['device-sync'], ['device-sync', []], false, true));
        req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor) return;
            const record: VaultState = cursor.value;
            if (scope) {
                const grant = record.peers.find(peer => peer.key === key && peer.secret === secret);
                const storage = record.storageGrants?.some(g => g.key === key && g.scope === scope);
                if (storage || (grant && !grant.removed)) {
                    fileId = (cursor.key as string[])[1];
                    revokeUploads(store, fileId, record, key, grant ? undefined : scope);
                    if (grant) {
                        grant.paused = grant.removed = true;
                        record.copyGrants = record.copyGrants?.filter(g => g.key !== key || !g.sync);
                    }
                    cursor.update(record);
                }
            } else if (record.peers.some(p => p.key === key) || record.copyGrants?.some(g => g.key === key) ||
                record.storageGrants?.some(g => g.key === key)) {
                discardLegacyVisibility(record);
                const id = (cursor.key as string[])[1];
                revokeUploads(store, id, record, key);
                record.peers = record.peers.filter(peer => peer.key !== key);
                record.copyGrants = record.copyGrants?.filter(grant => grant.key !== key);
                if (record.peers.length || record.copyGrants?.length || record.storageGrants?.length || record.previous) cursor.update(record);
                else cursor.delete();
            }
            cursor.continue();
        };
    });
    return fileId;
}

export const grantSecret = (scope: string, secret: string) => hash(encode('grant', scope, secret).buffer);

// Check persisted consent even when the vault is closed. A locked tab,
// a failed read or an offline peer is never evidence that a grant was removed.
export async function hasGrant(device: Device, scope: string) {
    const secret = await grantSecret(scope, device.secret);
    const db = await cacheDb();
    return new Promise<boolean>((resolve, reject) => {
        const tx = db.transaction('files', 'readonly');
        const store = tx.objectStore('files');
        const request = store.openCursor(IDBKeyRange.bound(['device-sync'], ['device-sync', []], false, true));
        let found = false;
        request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return;
            const record: VaultState = cursor.value;
            found = record.peers.some(p => p.key === device.key && p.secret === secret && !p.paused);
            if (!found) cursor.continue();
        };
        tx.oncomplete = () => resolve(found);
        tx.onabort = () => reject(tx.error || Error('storage'));
    });
}

// An explicit local removal queues a signed disconnect, never a remote delete.
// No filename, local ID, grant secret or vault bytes survive in the notice.
const removalKey = 'device-sync-removal';
export interface Removal { key: string; scope: string; token: string; expires: number; address?: string }
export const removalId = (key: string, scope: string) => [removalKey, key, scope];
const removalRange = (key: string) => IDBKeyRange.bound([removalKey, key], [removalKey, key, []], false, true);
function enqueue(store: IDBObjectStore, key: string, scope: string, address?: string) {
    const notice: Removal = { key, scope, token: nonce(), expires: Date.now() + 30 * 86400000 };
    if (address) notice.address = address;
    store.put(notice, removalId(key, scope));
}
// Explicitly stopping a vault is bilateral. Suspending the app or disconnecting
// the network never invokes this path. Keep the merge baseline for a later opt-in.
export function stopGrants(store: IDBObjectStore, fileId: string, record: VaultState, scope: string, selected?: Peer) {
    revokeUploads(store, fileId, record, selected?.key);
    for (const peer of selected ? [selected] : record.peers) {
        if (peer.paused) continue;
        peer.paused = true;
        peer.scope = scope;
        enqueue(store, peer.key, scope);
    }
}
export function queueRemovals(store: IDBObjectStore, id: string) {
    const request = store.get(vaultStateKey(id));
    request.onsuccess = () => {
        const record: VaultState | undefined = request.result;
        for (const { key, scope, removed } of record?.peers || []) {
            if (removed || !isDigest(scope)) continue;
            enqueue(store, key, scope);
        }
    };
}
export async function pendingRemovals(): Promise<Removal[]> {
    const db = await cacheDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction('files', 'readonly');
        const range = IDBKeyRange.bound([removalKey], [removalKey, []], false, true);
        const request = tx.objectStore('files').getAll(range);
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error || Error('storage'));
    });
}
export async function clearRemoval(notice: Removal) {
    const id = removalId(notice.key, notice.scope);
    await transaction<Removal>(id, (current, store) => {
        if (current?.token === notice.token) store.delete(id);
    });
}
