import type { SyncContribution } from 'app/extension-host/sync-contribution';
import { runtime, useMesh, useMeshEnabled } from './runtime';
import { canPairDevice } from './host';
import { queueRemovals } from './store';
import { checkLocalFileChange, PauseVaultSync, useDeviceSelection } from './vault-sync-method';
import { MeshNotice, VaultDeviceStatus } from './vault-status';
import { MeshConflicts } from './conflicts';

// Resolve the panel synchronously on first use. Standalone HTML cannot fetch chunks.
declare function require(module: './settings'): typeof import('./settings');
export const contribution: SyncContribution = {
    extension: { id: 'core.device-sync', name: 'KeeWebX Mesh', kind: 'sync' },
    get settings() { return require('./settings').MeshSettings; },
    Notice: MeshNotice,
    Conflicts: MeshConflicts,
    Status: VaultDeviceStatus,
    Pause: PauseVaultSync,
    useLifecycle: useMesh,
    useEnabled: useMeshEnabled,
    canPair: canPairDevice,
    refresh: model => runtime(model).refresh(),
    acceptCopy: (model, file, source, bytes) => runtime(model).acceptCopy(file, source, bytes),
    useSelection: useDeviceSelection,
    beforeLink: checkLocalFileChange,
    beforeRemoval: queueRemovals
};
