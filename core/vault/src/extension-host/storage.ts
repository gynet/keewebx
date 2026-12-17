import { defineCoreExtensions, type CoreExtension } from './registry';
import { StorageWebDav } from '@keewebx/webdav/storage';
import { StorageLocalFile } from '@keewebx/linked-local-file/storage';
import { linkedFileStorage } from '@keewebx/linked-local-file/contract';
import type { StorageFactory } from 'storage/registry';

interface StorageExtension extends CoreExtension<'storage'> {
    readonly providerId: string;
    readonly createAdapter: StorageFactory;
}

export const coreStorageExtensions = defineCoreExtensions([
    {
        id: 'core.storage.webdav', kind: 'storage', name: 'WebDAV', providerId: 'webdav',
        createAdapter: () => new StorageWebDav()
    },
    {
        id: 'core.storage.local-file', kind: 'storage', name: 'Linked local file', providerId: linkedFileStorage,
        createAdapter: () => new StorageLocalFile()
    }
] as const satisfies readonly StorageExtension[]);

export function createCoreStorageAdapters() {
    type Extension = typeof coreStorageExtensions[number];
    type Adapters = { [Entry in Extension as Entry['providerId']]: ReturnType<Entry['createAdapter']> };
    const adapters = new Map<string, ReturnType<StorageFactory>>();
    const extensions: readonly StorageExtension[] = coreStorageExtensions;
    for (const { providerId, createAdapter } of extensions) {
        if (providerId === 'cache' || adapters.has(providerId)) {
            throw new Error(`Reserved or duplicate Core storage ID: ${providerId}`);
        }
        const adapter = createAdapter();
        if (adapter.name !== providerId) {
            throw new Error(`Core storage adapter has a mismatched ID: ${providerId}`);
        }
        adapters.set(providerId, adapter);
    }
    return Object.fromEntries(adapters) as Adapters;
}
