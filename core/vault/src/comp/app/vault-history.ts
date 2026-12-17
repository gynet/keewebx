import { ByteUtils, Credentials, Kdbx, ProtectedValue } from 'kdbxweb';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { appendBackupVersion, BackupHistoryError, readBackupVersion, type BackupVersion } from '@keewebx/backup-history/storage';
import { credentialChangeVersion } from 'util/kdbxweb/credential-changes';
import { getSessionAccess } from './session-access';
import { exportVault, waitForSync } from './vault-files';

declare const __KW_BACKUP_HISTORY_PREVIEW_UNTIL__: number | null;
declare const __KW_BACKUP_HISTORY_PREVIEW__: boolean;

const backupHistoryPreview = typeof __KW_BACKUP_HISTORY_PREVIEW__ !== 'undefined' && __KW_BACKUP_HISTORY_PREVIEW__;
export const backupHistoryPreviewUntil = typeof __KW_BACKUP_HISTORY_PREVIEW_UNTIL__ === 'undefined'
    ? null : __KW_BACKUP_HISTORY_PREVIEW_UNTIL__;

export function historyPreviewActive(): boolean {
    return backupHistoryPreview && (backupHistoryPreviewUntil === null || Date.now() < backupHistoryPreviewUntil);
}

export function historyCaptureEnabled(model: AppModel): boolean {
    return historyPreviewActive() && model.settings.canSaveTo && !model.settings.disableOfflineStorage &&
        typeof indexedDB !== 'undefined' && typeof globalThis.crypto?.randomUUID === 'function';
}

export async function captureBackupVersion(model: AppModel, file: FileModel, signal: AbortSignal,
    hasDrafts: () => boolean): Promise<BackupVersion> {
    const access = getSessionAccess(model), epoch = access.epoch;
    const db = file.db, credentials = db.credentials, version = credentialChangeVersion(credentials);
    const assertCurrent = () => {
        signal.throwIfAborted();
        if (access.state !== 'open' || !access.isCurrent(epoch) || !file.active || file.demo ||
            model.files.get(file.id) !== file || file.db !== db || db.credentials !== credentials ||
            credentialChangeVersion(credentials) !== version || hasDrafts()) throw new BackupHistoryError('canceled');
        if (!historyPreviewActive()) throw new BackupHistoryError('expired');
        if (!historyCaptureEnabled(model)) throw new BackupHistoryError('disabled');
        if (file.chalResp || (!credentials.passwordHash && !credentials.keyFileHash)) {
            throw new BackupHistoryError('factors');
        }
    };
    assertCurrent();
    await waitForSync(file, signal);
    assertCurrent();
    const bytes = await exportVault(file);
    return appendBackupVersion(file.id, bytes, signal, assertCurrent);
}

/** The credentials used for this archived version are checked in memory. The live vault is never replaced. */
export async function verifyBackupVersion(model: AppModel, version: BackupVersion, password: string,
    keyFile: ArrayBuffer | undefined, signal: AbortSignal): Promise<ArrayBuffer> {
    const access = getSessionAccess(model), epoch = access.epoch;
    const assertCurrent = () => {
        signal.throwIfAborted();
        access.assertOpen(epoch);
        if (!model.settings.canSaveTo) throw new BackupHistoryError('disabled');
    };
    assertCurrent();
    const bytes = await readBackupVersion(version, signal);
    assertCurrent();
    const factor = password ? ProtectedValue.fromString(password) : null;
    const input = bytes.slice(0);
    try {
        const credentials = new Credentials(factor, keyFile);
        await Kdbx.load(input, credentials);
    } catch (error) {
        throw new BackupHistoryError((error as { code?: string })?.code === 'InvalidKey' ? 'credentials' : 'verification');
    }
    finally {
        ByteUtils.zeroBuffer(input);
        if (factor) {
            ByteUtils.zeroBuffer(factor.value);
            ByteUtils.zeroBuffer(factor.salt);
        }
    }
    assertCurrent();
    return bytes;
}
