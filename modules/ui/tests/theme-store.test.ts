import { expect, test } from 'bun:test';
import { fixturePack } from '../../extension-contract/tests/fixture';
import { createThemeStore, directoryPreferencesKey, directoryThemeKey, readThemePreferences, selectedTheme } from '../src/extensions/core/themes/theme-store';

const hostVersion = '0.4.16';

function setup() {
    const key = 'test-packs';
    const records = new Map<string, string>();
    let quotaExceeded = false;
    const storage = {
        getItem: (name: string) => records.get(name) ?? null,
        setItem: (name: string, value: string) => {
            if (quotaExceeded) throw new Error('Quota exceeded');
            records.set(name, value);
        }
    };
    return { storage, store: createThemeStore(storage, key, hostVersion),
        saved: () => storage.getItem(key), exhaustQuota: () => { quotaExceeded = true; } };
}

test('installation, preview selection, reload, pause and removal have independent state transitions', () => {
    const { store, saved } = setup();
    const pack = fixturePack();
    store.install(pack);
    expect(selectedTheme(store.state(), hostVersion)).toBeUndefined();
    store.select({ packId: pack.id, pairId: 'harbor' });
    expect(selectedTheme(readThemePreferences(saved()), hostVersion)?.id).toBe('harbor');
    store.pause(true);
    expect(selectedTheme(store.state(), hostVersion)).toBeUndefined();
    expect(store.state().packs).toHaveLength(1);
    store.pause(false);
    expect(selectedTheme(store.state(), hostVersion)?.id).toBe('harbor');
    store.remove(pack.id);
    expect(store.state().selection).toBeNull();
    expect(selectedTheme(store.state(), hostVersion)).toBeUndefined();
});

test('failed writes, downgrades and same-version replacements preserve the installed package and selection', () => {
    const { store, saved, exhaustQuota } = setup();
    const pack = fixturePack({ version: '2.0.0' });
    store.install(pack, 'harbor');
    const initial = saved();
    expect(() => store.install({ ...pack, name: 'Different' })).toThrow('same-version');
    expect(() => store.install({ ...pack, version: '2.0.0+rebuild' })).toThrow('same-version');
    expect(() => store.install({ ...pack, version: '1.0.0' })).toThrow('old-version');
    expect(() => store.install({ ...pack, author: 'Someone else', version: '3.0.0' })).toThrow('different-author');
    exhaustQuota();
    expect(() => store.remove(pack.id)).toThrow('persist');
    expect(saved()).toBe(initial);
    expect(selectedTheme(store.state(), hostVersion)?.id).toBe('harbor');
});

test('damaged, duplicate and incompatible saved packs cannot activate', () => {
    const pack = fixturePack();
    const base = { schemaVersion: 1, paused: false, selection: { packId: pack.id, pairId: 'harbor' } };
    for (const packs of [[pack, pack], [{ ...pack, version: 'garbled' }], [{ ...pack, minHostVersion: '1.0.0' }]]) {
        expect(selectedTheme(readThemePreferences(JSON.stringify({ ...base, packs })), hostVersion)).toBeUndefined();
    }
    expect(selectedTheme(readThemePreferences('corrupt'), hostVersion)).toBeUndefined();
});

for (const signed of [false, true]) test(`an older host preserves a newer ${signed ? 'directory' : 'local'} theme`, () => {
    const key = 'test-packs';
    const { storage } = setup();
    const newer = '0.5.0';
    const pack = fixturePack({ minHostVersion: newer, version: '2.0.0' });
    const source = createThemeStore(storage, key, newer);
    if (signed) {
        const entry = {
            id: pack.id, name: pack.name, author: pack.author, publisher: 'Sample Studio', version: pack.version,
            minHostVersion: newer, sha256: 'a'.repeat(64), bytes: 100
        };
        const directory = {
            sequence: 2, digest: 'b'.repeat(64), expiresAt: Date.now() + 60_000, entries: [entry], withdrawn: []
        };
        source.acceptDirectory(directory);
        source.installDirectory(pack, entry, directory, 'harbor');
    } else {
        source.install(pack, 'harbor');
    }
    const selection = { packId: signed ? directoryThemeKey(pack.id) : pack.id, pairId: 'harbor' };
    const legacy = createThemeStore(storage, key, hostVersion);
    expect(selectedTheme(legacy.state(), hostVersion)).toBeUndefined();
    expect(legacy.state().selection).toEqual(selection);
    expect(() => legacy.select(selection)).toThrow('incompatible');
    legacy.pause(true);
    legacy.pause(false);

    const restored = createThemeStore(storage, key, newer).state();
    expect(restored.selection).toEqual(selection);
    expect(selectedTheme(restored, newer)?.id).toBe('harbor');
    expect(signed ? restored.directory.packs[0].pack.version : restored.packs[0].version).toBe('2.0.0');
});

test('the signed directory preserves the local theme record used by older builds', () => {
    const key = 'test-packs';
    const records = new Map<string, string>();
    const storage = {
        getItem: (name: string) => records.get(name) ?? null,
        setItem: (name: string, value: string) => { records.set(name, value); }
    };
    const store = createThemeStore(storage, key, '0.4.16');
    store.install(fixturePack(), 'harbor');
    const earlier = records.get(key)!;
    expect(Object.keys(JSON.parse(earlier)).sort()).toEqual(['packs', 'paused', 'schemaVersion', 'selection']);
    store.acceptDirectory({ sequence: 2, digest: 'a'.repeat(64), expiresAt: Date.now() + 60000, entries: [], withdrawn: [] });
    store.pause(true);
    expect(records.get(key)).toBe(earlier);
    expect(records.has(directoryPreferencesKey(key))).toBe(true);
    const reloaded = createThemeStore(storage, key, '0.4.16').state();
    expect(reloaded.directory.checkpoint?.sequence).toBe(2);
    expect(reloaded.paused).toBe(true);
});
