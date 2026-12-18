import { afterEach, beforeEach, expect, test } from 'bun:test';
import { FileInfoCollection as files } from '../src/collections/file-info-collection';

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
const selected = { id: 'a', name: 'First' };
const other = { id: 'b', name: 'Second' };
let storage: { fileInfo: string };

beforeEach(async () => {
    storage = { fileInfo: JSON.stringify([selected, other]) };
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
    await files.load();
});

afterEach(() => {
    files.length = 0;
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
});

test('a retry uses the latest list, preserving extensions, order and other pending rows', () => {
    const kept = files.get(other.id);
    const added = { id: 'c', name: 'Third', extra: { revision: 2 } };
    storage.fileInfo = JSON.stringify([added, selected, other]);
    expect(files.tryRemovePersisted(selected.id)).toBe('removed');
    expect(JSON.parse(storage.fileInfo)).toEqual([added, other]);
    expect(files.map(file => file.id)).toEqual(['c', 'b']);
    expect(files.get(other.id)).toBe(kept);
});

test('an already removed row needs no second list write', () => {
    const latest = JSON.stringify([other], null, 2);
    Object.defineProperty(storage, 'fileInfo', { value: latest, writable: false });
    expect(files.tryRemovePersisted(selected.id)).toBe('removed');
    expect(storage.fileInfo).toBe(latest);
    expect(files.map(file => file.id)).toEqual(['b']);
});

test('when another tab completed removal, a refresh may only drop an absent row', () => {
    const original = storage.fileInfo;
    expect(files.tryRemovePersisted(selected.id, 'refresh')).toBe('changed');
    expect(storage.fileInfo).toBe(original);
    expect(files.get(selected.id)).toBeDefined();
    storage.fileInfo = JSON.stringify([other]);
    expect(files.tryRemovePersisted(selected.id, 'refresh')).toBe('removed');
    expect(files.map(file => file.id)).toEqual([other.id]);
});

test('a changed target with the same ID cannot be deleted by a stale selection', () => {
    const first = files.get(selected.id)!;
    expect(files.matchesPersisted(first)).toBe(true);
    const latest = JSON.stringify([{ ...selected, rev: 'replacement' }, other]);
    storage.fileInfo = latest;
    expect(files.matchesPersisted(first)).toBe(false);
    expect(files.tryRemovePersisted(selected.id)).toBe('changed');
    expect(storage.fileInfo).toBe(latest);
    expect(files.get(selected.id)).toBe(first);
});

test('a freshly saved entry with an omitted optional field still matches its stored row', () => {
    const first = files.get(selected.id)!;
    Reflect.set(first, 'rev', undefined);
    files.save();
    expect(JSON.parse(storage.fileInfo)[0]).not.toHaveProperty('rev');
    expect(files.matchesPersisted(first)).toBe(true);
    expect(files.tryRemovePersisted(selected.id)).toBe('removed');
});

test('an unreadable or ambiguous list keeps the retry and cannot be overwritten', () => {
    const before = files.toJSON();
    for (const invalid of ['', '{', '{}', '[null]', '[{}]', JSON.stringify([selected, selected])]) {
        storage.fileInfo = invalid;
        expect(files.tryRemovePersisted(selected.id)).toBe('retry');
        expect(storage.fileInfo).toBe(invalid);
        expect(files.toJSON()).toEqual(before);
    }
    storage.fileInfo = JSON.stringify([selected, other]);
    expect(files.tryRemovePersisted(selected.id)).toBe('removed');
    expect(JSON.parse(storage.fileInfo)).toEqual([other]);
});
