import type { SyncContribution } from 'app/extension-host/sync-contribution';
import { runtime, useDeviceSync, useDeviceSyncEnabled } from './runtime';
import { canPairDevice } from './host';
import { queueRemovals } from './store';
import { checkLocalFileChange, PauseVaultSync, useDeviceSelection } from './vault-sync-method';
import { DeviceSyncNotice, VaultDeviceStatus } from './vault-status';
import { DeviceSyncConflicts } from './conflicts';

// Resolve the panel synchronously on first use. Standalone HTML cannot fetch chunks.
declare function require(module: './settings'): typeof import('./settings');
export const contribution: SyncContribution = {
    extension: { id: 'core.device-sync', name: 'Device Sync', kind: 'sync' },
    get settings() { return require('./settings').DeviceSyncSettings; },
    Notice: DeviceSyncNotice,
    Conflicts: DeviceSyncConflicts,
    Status: VaultDeviceStatus,
    Pause: PauseVaultSync,
    useLifecycle: useDeviceSync,
    useEnabled: useDeviceSyncEnabled,
    canPair: canPairDevice,
    refresh: model => runtime(model).refresh(),
    acceptCopy: (model, file, source, bytes) => runtime(model).acceptCopy(file, source, bytes),
    useSelection: useDeviceSelection,
    beforeLink: checkLocalFileChange,
    beforeRemoval: queueRemovals
};
