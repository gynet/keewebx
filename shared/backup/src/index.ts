import { hash, isDigest } from '@keewebx/crypto';

/** Persisted separately from the encrypted bytes, keyed by id. */
export interface BackupVersion {
    readonly id: string;
    readonly vaultId: string;
    readonly savedAt: number;
    readonly byteLength: number;
    readonly digest: string;
}

export interface BackupSnapshot {
    readonly version: BackupVersion;
    readonly bytes: ArrayBuffer;
}

export const backupHistoryLimit = 20;
export const backupByteLimit = 64 * 1024 * 1024;

/** All vaults in a history share one quota. Recheck inside the write transaction. */
export function canAppendBackup(existing: readonly BackupVersion[], byteLength: number): boolean {
    if (existing.length >= backupHistoryLimit || !Number.isSafeInteger(byteLength) ||
        byteLength < 0 || byteLength > backupByteLimit) return false;
    let remaining = backupByteLimit - byteLength;
    for (const version of existing) {
        const size = version.byteLength;
        if (!Number.isSafeInteger(size) || size < 0 || size > remaining) return false;
        remaining -= size;
    }
    return true;
}

/** An oversized payload is refused before copying or hashing. */
export async function createBackupSnapshot(vaultId: string, encrypted: ArrayBuffer): Promise<BackupSnapshot | undefined> {
    if (!canAppendBackup([], encrypted.byteLength)) return undefined;
    // Keep the bytes to be committed independent of the caller throughout the async write.
    const bytes = encrypted.slice(0);
    const version = {
        id: crypto.randomUUID(), vaultId, savedAt: Date.now(), byteLength: bytes.byteLength, digest: await hash(bytes)
    };
    return { version, bytes };
}

/** Return only the bytes checked against the recorded digest. This does not authenticate the metadata. */
export async function verifyBackupSnapshot(version: BackupVersion, payload: unknown): Promise<ArrayBuffer | undefined> {
    const { byteLength, digest } = version;
    if (!(payload instanceof ArrayBuffer) || payload.byteLength !== byteLength ||
        byteLength > backupByteLimit || !isDigest(digest)) return undefined;
    const bytes = payload.slice(0);
    return await hash(bytes) === digest ? bytes : undefined;
}

export function newestBackupsFirst(versions: readonly BackupVersion[]): BackupVersion[] {
    return [...versions].sort((a, b) => b.savedAt - a.savedAt);
}
