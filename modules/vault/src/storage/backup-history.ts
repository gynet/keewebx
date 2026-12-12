import { ByteUtils, CryptoEngine } from 'kdbxweb';
import { storageKey } from 'comp/settings/storage-namespace';

export interface BackupVersion {
    readonly id: string;
    readonly vaultId: string;
    readonly savedAt: number;
    readonly byteLength: number;
    readonly digest: string;
}

export const backupHistoryLimit = 20;
const byteLimit = 64 * 1024 * 1024;
const metadataStore = 'versions';
const payloadStore = 'encrypted-vaults';

const digest = async (bytes: ArrayBuffer) => ByteUtils.bytesToHex(await CryptoEngine.sha256(bytes));

export class BackupHistoryError extends Error {
    constructor(readonly code: 'capacity' | 'integrity' | 'expired' | 'canceled' | 'credentials' | 'factors' | 'disabled' | 'key-file' | 'verification') {
        super(code);
        this.name = 'BackupHistoryError';
    }
}

function openHistory(signal: AbortSignal): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const request = indexedDB.open(storageKey('backup-history'), 1);
        const aborted = () => reject(signal.reason);
        signal.addEventListener('abort', aborted, { once: true });
        request.onupgradeneeded = () => {
            if (signal.aborted) { request.transaction?.abort(); return; }
            request.result.createObjectStore(metadataStore, { keyPath: 'id' });
            request.result.createObjectStore(payloadStore);
        };
        request.onsuccess = () => {
            signal.removeEventListener('abort', aborted);
            const db = request.result;
            if (signal.aborted) db.close();
            else {
                db.onversionchange = () => db.close();
                resolve(db);
            }
        };
        request.onerror = () => {
            signal.removeEventListener('abort', aborted);
            reject(request.error);
        };
    });
}

async function transact<T>(mode: IDBTransactionMode, signal: AbortSignal, action: (
    versions: IDBObjectStore, payloads: IDBObjectStore, result: (value: T) => void, fail: (error: unknown) => void
) => void): Promise<T> {
    const db = await openHistory(signal);
    try {
        signal.throwIfAborted();
        return await new Promise<T>((resolve, reject) => {
            const tx = db.transaction([metadataStore, payloadStore], mode, { durability: 'strict' });
            let value: T;
            let failure: unknown;
            const abort = () => {
                try { tx.abort(); } catch { /* An already committed copy is complete. */ }
            };
            const fail = (error: unknown) => { failure = error; abort(); };
            const cleanup = () => signal.removeEventListener('abort', abort);
            tx.oncomplete = () => { cleanup(); resolve(value); };
            tx.onabort = () => { cleanup(); reject(failure ?? tx.error ?? signal.reason ?? new Error('Backup transaction aborted')); };
            signal.addEventListener('abort', abort, { once: true });
            try {
                action(tx.objectStore(metadataStore), tx.objectStore(payloadStore), result => { value = result; }, fail);
            } catch (error) { fail(error); }
        });
    } finally { db.close(); }
}

export function listBackupVersions(signal: AbortSignal): Promise<BackupVersion[]> {
    return transact('readonly', signal, (versions, _payloads, result) => {
        const request = versions.getAll();
        request.onsuccess = () => result((request.result as BackupVersion[]).sort((a, b) => b.savedAt - a.savedAt));
    });
}

/** A retained version and its index commit together. Concurrent writes share the same quota. */
export async function appendBackupVersion(vaultId: string, bytes: ArrayBuffer, signal: AbortSignal,
    assertCaptureAllowed: () => void): Promise<BackupVersion> {
    assertCaptureAllowed();
    if (bytes.byteLength > byteLimit) throw new BackupHistoryError('capacity');
    const record: BackupVersion = {
        id: crypto.randomUUID(), vaultId, savedAt: Date.now(), byteLength: bytes.byteLength, digest: await digest(bytes)
    };
    return transact('readwrite', signal, (versions, payloads, result, fail) => {
        const request = versions.getAll();
        request.onsuccess = () => {
            try {
                assertCaptureAllowed();
                const existing = request.result as BackupVersion[];
                if (existing.length >= backupHistoryLimit ||
                    existing.reduce((size, item) => size + item.byteLength, record.byteLength) > byteLimit) {
                    throw new BackupHistoryError('capacity');
                }
                versions.add(record);
                payloads.add(bytes, record.id);
                result(record);
            } catch (error) { fail(error); }
        };
    });
}

export async function readBackupVersion(version: BackupVersion, signal: AbortSignal): Promise<ArrayBuffer> {
    const bytes = await transact<unknown>('readonly', signal, (_versions, payloads, result) => {
        const request = payloads.get(version.id);
        request.onsuccess = () => result(request.result);
    });
    if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== version.byteLength || bytes.byteLength > byteLimit ||
        await digest(bytes) !== version.digest) throw new BackupHistoryError('integrity');
    signal.throwIfAborted();
    return bytes;
}

export async function removeBackupVersion(version: BackupVersion, signal: AbortSignal): Promise<void> {
    return transact('readwrite', signal, (versions, payloads, result) => {
        versions.delete(version.id);
        payloads.delete(version.id);
        result(undefined);
    });
}
