import { createContext, type ComponentType } from 'preact';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { CoreExtension } from 'vault/extensions/core/registry';

export interface ReceivedVault {
    source: { id: string; owner: string };
    name: string;
    bytes: ArrayBuffer;
}

export const ReceiveVault = createContext<((copy: ReceivedVault) => void) | undefined>(undefined);

type Workspace = { model: AppModel };
type Vault = Workspace & { file: FileModel };

// Trusted, bundled UI only. The host never hands an external script a model.
export interface SyncContribution {
    extension: CoreExtension<'sync'> & { id: 'core.device-sync' };
    settings: ComponentType<Workspace & { onManageLocalFile(): void }>;
    Notice: ComponentType<Workspace>;
    Conflicts: ComponentType<Workspace>;
    Status: ComponentType<Vault>;
    Pause: ComponentType<Vault>;
    useLifecycle(model: AppModel): boolean;
    useEnabled(model: AppModel): boolean;
    canPair(model: AppModel): boolean;
    refresh(model: AppModel): void;
    acceptCopy(model: AppModel, file: FileModel, source: ReceivedVault['source'], bytes: ArrayBuffer): Promise<void>;
    useSelection(model: AppModel, id?: string, locked?: boolean): boolean | 'error' | undefined;
    beforeLink(model: AppModel, file: FileModel, linking: boolean, current: () => boolean): Promise<void>;
    beforeRemoval(store: IDBObjectStore, id: string): void;
}
