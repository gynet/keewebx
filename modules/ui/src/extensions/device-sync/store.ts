import { Storage } from 'storage';
import { check, generateIdentity, identity, Identity } from 'comp/device-sync/identity';
import type { Pair } from 'comp/device-sync/pairing';
import { sameBytes } from 'comp/app/vault-merge';

export interface Peer extends Pair {
    name: string;
    paused?: boolean;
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
    // Both the pairing and the vault root must still match after a re-import.
    visibleTo?: { key: string; id: string }[];
    previous?: ArrayBuffer;
}
const recordKey = (id: string) => ['device-sync', id];

async function cacheDb() {
    const io = Storage.cache.io!;
    await new Promise<void>((resolve, reject) => io.initDb(err => err ? reject(err) : resolve()));
    return io.db!;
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
        const key = ['device-sync-key'];
        if (!await transaction<CryptoKeyPair>(key)) {
            const keys = await generateIdentity();
            await transaction<CryptoKeyPair>(key, (existing, store) => { if (!existing) store.add(keys, key); });
        }
        return identity(await transaction<CryptoKeyPair>(key));
    })().catch(error => { activeIdentity = undefined; throw error; });
    return activeIdentity;
}

// Before unlock, only check whether this vault has sync history. Never load
// peer identities, pairing secrets or snapshots into the lock screen.
export async function hasSyncRecord(id: string): Promise<boolean> {
    const db = await cacheDb();
    return new Promise((resolve, reject) => {
        const request = db.transaction('files').objectStore('files').getKey(recordKey(id));
        request.onsuccess = () => resolve(request.result !== undefined);
        request.onerror = () => reject(request.error);
    });
}

export async function state(id: string): Promise<VaultState> {
    return await transaction<VaultState>(recordKey(id)) || { peers: [] };
}
export async function saved(id: string) {
    const bytes = await transaction<ArrayBuffer>(id);
    check(bytes instanceof ArrayBuffer && bytes.byteLength, 'not saved');
    return bytes;
}
export async function update(id: string, edit: (record: VaultState) => void, expected?: ArrayBuffer, next?: ArrayBuffer, validate?: () => void) {
    const key = recordKey(id);
    await transaction<VaultState>(key, (record = { peers: [] }, store) => {
        edit(record);
        if (next && expected) {
            record.previous = expected;
            store.put(next, id);
        }
        if (!record.peers.length && !record.visibleTo?.length) store.delete(key);
        else store.put(record, key);
    }, expected && { id, bytes: expected, validate });
}

export interface Device extends Pair { name: string; }
const devicesKey = ['device-sync-devices', 1];
export const devices = async (): Promise<Device[]> => await transaction<Device[]>(devicesKey) || [];

export async function addDevice(device: Device, current: () => boolean) {
    await transaction<Device[]>(devicesKey, (list = [], store) => {
        check(current() && !list.some(d => d.key === device.key), 'invalid pairing');
        store.put([...list, device], devicesKey);
    });
}

// Removing a device drops all its local grants, including grants for closed vaults.
export async function removeDevice(key: string) {
    await transaction<Device[]>(devicesKey, (list = [], store) => {
        store.put(list.filter(d => d.key !== key), devicesKey);
        const req = store.openCursor(IDBKeyRange.bound(['device-sync'], ['device-sync', []], false, true));
        req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor) return;
            const record: VaultState = cursor.value;
            record.peers = record.peers.filter(peer => peer.key !== key);
            record.visibleTo = record.visibleTo?.filter(grant => grant.key !== key);
            if (record.peers.length || record.visibleTo?.length) cursor.update(record);
            else cursor.delete();
            cursor.continue();
        };
    });
}
