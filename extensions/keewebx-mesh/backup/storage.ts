import {
    canAppendBackup, createBackupSnapshot, newestBackupsFirst, verifyBackupSnapshot, type BackupVersion
} from '@keewebx/backup';
import { storageKey } from 'comp/settings/storage-namespace';

export { backupHistoryLimit, type BackupVersion } from '@keewebx/backup';

const metadataStore = 'versions';
const payloadStore = 'encrypted-vaults';

export class BackupHistoryError extends Error {
    constructor(readonly code: 'capacity' | 'integrity' | 'expired' | 'canceled' | 'credentials' | 'factors' | 'disabled' | 'key-file' | 'verification') {
        super(code);
        this.name = 'BackupHistoryError';
    }
}

async function openHistory(signal: AbortSignal, create: boolean): Promise<IDBDatabase | undefined> {
    signal.throwIfAborted();
    const name = storageKey('backup-history');
    if (!create && typeof indexedDB.databases === 'function') {
        const databases = await indexedDB.databases().catch(() => undefined);
        signal.throwIfAborted();
        // WebKit can list a version-zero database after an aborted creation.
        if (databases && !databases.some(database => database.name === name && database.version !== 0)) return undefined;
    }
    return new Promise((resolve, reject) => {
        const request = create ? indexedDB.open(name, 1) : indexedDB.open(name);
        let missing = false;
        const aborted = () => reject(signal.reason);
        signal.addEventListener('abort', aborted, { once: true });
        request.onupgradeneeded = () => {
            if (signal.aborted || !create) {
                // Aborting the initial upgrade leaves an absent database absent.
                missing = !create;
                request.transaction?.abort();
                return;
            }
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
            if (missing && !signal.aborted) resolve(undefined);
            else reject(request.error);
        };
    });
}

async function transact<T>(mode: IDBTransactionMode, signal: AbortSignal, absent: T, action: (
    versions: IDBObjectStore, payloads: IDBObjectStore, result: (value: T) => void, fail: (error: unknown) => void
) => void, create = false): Promise<T> {
    const db = await openHistory(signal, create);
    if (!db) return absent;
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
    return transact<BackupVersion[]>('readonly', signal, [], (versions, _payloads, result) => {
        const request = versions.getAll();
        request.onsuccess = () => result(newestBackupsFirst(request.result));
    });
}

export function hasBackupVersions(signal: AbortSignal): Promise<boolean> {
    return transact('readonly', signal, false, (versions, _payloads, result) => {
        const request = versions.count();
        request.onsuccess = () => result(request.result > 0);
    });
}

/** A retained version and its index commit together. Concurrent writes share the same quota. */
export async function appendBackupVersion(vaultId: string, bytes: ArrayBuffer, signal: AbortSignal,
    assertCaptureAllowed: () => void): Promise<BackupVersion> {
    assertCaptureAllowed();
    const snapshot = await createBackupSnapshot(vaultId, bytes);
    if (!snapshot) throw new BackupHistoryError('capacity');
    const { version, bytes: payload } = snapshot;
    const written = await transact<BackupVersion | undefined>('readwrite', signal, undefined, (versions, payloads, result, fail) => {
        const request = versions.getAll();
        request.onsuccess = () => {
            try {
                assertCaptureAllowed();
                if (!canAppendBackup(request.result, version.byteLength)) throw new BackupHistoryError('capacity');
                versions.add(version);
                payloads.add(payload, version.id);
                result(version);
            } catch (error) { fail(error); }
        };
    }, true).catch(error => {
        if (error instanceof DOMException && error.name === 'QuotaExceededError') {
            throw new BackupHistoryError('capacity');
        }
        throw error;
    });
    if (!written) throw new BackupHistoryError('canceled');
    return written;
}

export async function readBackupVersion(version: BackupVersion, signal: AbortSignal): Promise<ArrayBuffer> {
    const payload = await transact<unknown>('readonly', signal, undefined, (_versions, payloads, result) => {
        const request = payloads.get(version.id);
        request.onsuccess = () => result(request.result);
    });
    const bytes = await verifyBackupSnapshot(version, payload);
    if (!bytes) throw new BackupHistoryError('integrity');
    signal.throwIfAborted();
    return bytes;
}

export async function removeBackupVersion(version: BackupVersion, signal: AbortSignal): Promise<void> {
    return transact('readwrite', signal, undefined, (versions, payloads, result) => {
        versions.delete(version.id);
        payloads.delete(version.id);
        result(undefined);
    });
}
