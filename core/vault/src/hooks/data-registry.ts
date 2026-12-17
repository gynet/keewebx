import type { StorageFactory } from 'storage/registry';

const settings = new Map<string, unknown>();
const fileInfoFields = new Map<string, unknown>();
const storageFactories = new Map<string, StorageFactory>();

export function registerDefaultSetting(key: string, value: unknown): void {
    settings.set(key, value);
}

export function registerFileInfoField(name: string, defaultValue: unknown): void {
    fileInfoFields.set(name, defaultValue);
}

export function registerStorage(name: string, factory: StorageFactory): void {
    if (!/^[a-z][a-zA-Z0-9-]*$/.test(name)) throw new Error(`Invalid storage ID: ${name}`);
    if (storageFactories.has(name)) throw new Error(`Duplicate storage registration: ${name}`);
    storageFactories.set(name, factory);
}

export function getRegisteredSettings(): ReadonlyMap<string, unknown> {
    return settings;
}

export function getRegisteredFileInfoFields(): ReadonlyMap<string, unknown> {
    return fileInfoFields;
}

export function getRegisteredStorages(): ReadonlyMap<string, StorageFactory> {
    return storageFactories;
}
