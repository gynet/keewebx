import { expect, test } from 'bun:test';
import { fixturePack } from '../../extension-contract/tests/fixture';
import { createThemeStore, readThemePreferences, selectedTheme } from '../src/extensions/theme-store';

function setup() {
    let data: string | null = null;
    let quotaExceeded = false;
    const storage = {
        getItem: () => data,
        setItem: (_key: string, value: string) => {
            if (quotaExceeded) throw new Error('Quota exceeded');
            data = value;
        }
    };
    return { store: createThemeStore(storage, 'test-packs', '0.4.16'),
        saved: () => data, exhaustQuota: () => { quotaExceeded = true; } };
}

test('installation, preview selection, reload, pause and removal have independent state transitions', () => {
    const { store, saved } = setup();
    const pack = fixturePack();
    store.install(pack);
    expect(selectedTheme(store.state())).toBeUndefined();
    store.select({ packId: pack.id, pairId: 'harbor' });
    expect(selectedTheme(readThemePreferences(saved(), '0.4.16'))?.id).toBe('harbor');
    store.pause(true);
    expect(selectedTheme(store.state())).toBeUndefined();
    expect(store.state().packs).toHaveLength(1);
    store.pause(false);
    expect(selectedTheme(store.state())?.id).toBe('harbor');
    store.remove(pack.id);
    expect(store.state().selection).toBeNull();
    expect(selectedTheme(store.state())).toBeUndefined();
});

test('failed writes, downgrades and same-version replacements preserve the installed package and selection', () => {
    const { store, saved, exhaustQuota } = setup();
    const pack = fixturePack({ version: '2.0.0' });
    store.install(pack, 'harbor');
    const initial = saved();
    expect(() => store.install({ ...pack, name: 'Different' })).toThrow('same-version');
    expect(() => store.install({ ...pack, version: '1.0.0' })).toThrow('old-version');
    expect(() => store.install({ ...pack, author: 'Someone else', version: '3.0.0' })).toThrow('different-author');
    exhaustQuota();
    expect(() => store.remove(pack.id)).toThrow('persist');
    expect(saved()).toBe(initial);
    expect(selectedTheme(store.state())?.id).toBe('harbor');
});

test('damaged, duplicate and incompatible saved packs cannot activate', () => {
    const pack = fixturePack();
    const base = { schemaVersion: 1, paused: false, selection: { packId: pack.id, pairId: 'harbor' } };
    for (const packs of [[pack, pack], [{ ...pack, version: 'garbled' }], [{ ...pack, minHostVersion: '1.0.0' }]]) {
        expect(selectedTheme(readThemePreferences(JSON.stringify({ ...base, packs }), '0.4.16'))).toBeUndefined();
    }
    expect(selectedTheme(readThemePreferences('corrupt', '0.4.16'))).toBeUndefined();
});
