import { hasSyncRecord, useReservedStorage } from './sync-history';
import type { SyncContribution } from './sync-contribution';

declare const __KW_DEVICE_SYNC__: boolean;
declare function require(module: '@keewebx/device-sync'): { contribution: SyncContribution };

// Resolve once, before rendering. Hook order never changes when sync is paused.
// The compile-time branch keeps the entire provider out of a local-only build.
export const vaultSync = typeof __KW_DEVICE_SYNC__ === 'undefined' || __KW_DEVICE_SYNC__
    ? require('@keewebx/device-sync').contribution : undefined;

const hidden = () => null;
export const DeviceSyncNotice = vaultSync?.Notice ?? hidden;
export const DeviceSyncConflicts = vaultSync?.Conflicts ?? hidden;
export const VaultDeviceStatus = vaultSync?.Status ?? hidden;
export const PauseVaultSync = vaultSync?.Pause ?? hidden;
export const useDeviceSync = vaultSync?.useLifecycle ?? (() => false);
export const useDeviceSyncEnabled = vaultSync?.useEnabled ?? (() => false);
export const useDeviceSelection = vaultSync?.useSelection ?? useReservedStorage;

export const checkLocalFileChange: SyncContribution['beforeLink'] = vaultSync?.beforeLink ??
    (async (_model, file) => {
        if (await hasSyncRecord(file.id)) {
            throw Error('Open this vault in a build with Device Sync to change its storage.');
        }
    });
