import { StorageCache } from 'storage/impl/storage-cache';
import { createCoreStorageAdapters } from 'vault/extensions/core/storage';
import { getRegisteredStorages } from 'hooks/data-registry';
import { createStorageRegistry } from './registry';

// Existing callers and on-disk descriptors address providers by their stable storage IDs.
const registry = createStorageRegistry({ cache: new StorageCache(), ...createCoreStorageAdapters() });

export const Storage = registry.storage;

export function applyRegisteredStorages(): void {
    registry.registerFactories(getRegisteredStorages());
}

export function initStorages(): void {
    registry.init();
}
