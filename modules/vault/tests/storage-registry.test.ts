import { expect, mock, test } from 'bun:test';
import { getRegisteredStorages, registerStorage } from '../src/hooks/data-registry';
import { createStorageRegistry, type StorageFactory } from '../src/storage/registry';

function adapter(name: string) {
    return { name, enabled: true, init: mock() };
}

test('legacy providers are constructed and initialized once alongside Core adapters', () => {
    const cache = adapter('cache');
    const webdav = adapter('webdav');
    const extra = adapter('example');
    const factory = mock(() => extra);
    const registry = createStorageRegistry({ cache, webdav });
    const registrations = new Map([['example', factory]]);

    registry.registerFactories(registrations);
    registry.registerFactories(registrations);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(extra.init).not.toHaveBeenCalled();
    expect(registry.storage.webdav).toBe(webdav);
    expect(registry.storage.example).toBe(extra);

    registry.init();
    registry.init();
    for (const entry of [cache, webdav, extra]) expect(entry.init).toHaveBeenCalledTimes(1);
});

test('Core adapter IDs cannot be overwritten by build registrations', () => {
    const cache = adapter('cache');
    const extra = mock(() => adapter('example'));
    const registry = createStorageRegistry({ cache });
    expect(() => registry.registerFactories(new Map<string, StorageFactory>([
        ['example', extra], ['cache', () => adapter('cache')]
    ]))).toThrow('Storage ID already registered: cache');
    expect(extra).not.toHaveBeenCalled();
    expect(registry.storage.cache).toBe(cache);
    expect(registry.storage.example).toBeUndefined();
});

test('a mismatched provider cannot leave other registrations partially installed', () => {
    const registry = createStorageRegistry({ cache: adapter('cache') });
    expect(() => registry.registerFactories(new Map([
        ['example', () => adapter('example')], ['second', () => adapter('wrong')]
    ]))).toThrow('Invalid storage adapter: second');
    expect(Object.keys(registry.storage)).toEqual(['cache']);
});

test('build registrations reject duplicates without replacing the original factory', () => {
    const factory = () => adapter('example');
    registerStorage('example', factory);
    expect(() => registerStorage('example', () => adapter('example'))).toThrow('Duplicate storage registration');
    expect(() => registerStorage('__proto__', factory)).toThrow('Invalid storage ID');
    expect(getRegisteredStorages().get('example')).toBe(factory);
});
