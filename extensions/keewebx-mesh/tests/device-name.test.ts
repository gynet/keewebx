import { afterEach, expect, mock, test } from 'bun:test';
import { browserKind, saveSelfName, selfName, storedName } from '../device-name';

const key = 'deviceSync.localName.v1';
const original = ['navigator', 'localStorage'].map(name =>
    [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);

function install(name: string, value: unknown) {
    Object.defineProperty(globalThis, name, { value, configurable: true });
}

afterEach(() => {
    for (const [name, descriptor] of original) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
    }
});

function profile() {
    const values = new Map<string, string>();
    const setItem = mock((key: string, value: string) => values.set(key, value));
    const removeItem = mock((key: string) => values.delete(key));
    install('localStorage', { getItem: (key: string) => values.get(key) ?? null, setItem, removeItem });
    install('navigator', { userAgent: 'Desktop', platform: 'MacIntel', maxTouchPoints: 0 });
    return { values, setItem, removeItem };
}

test('automatic names are generic and localized placeholders never become stored or advertised names', () => {
    const { values } = profile();
    expect(browserKind()).toBe('desktop');
    expect(storedName()).toBe('');
    expect(selfName('桌面浏览器')).toBe('桌面浏览器');
    expect(selfName()).toBe('Desktop browser');
    install('navigator', { userAgent: 'Desktop', platform: 'MacIntel', maxTouchPoints: 5 });
    expect(browserKind()).toBe('mobile');
    expect(selfName()).toBe('Mobile browser');
    install('navigator', { userAgent: 'Android', platform: 'Linux', maxTouchPoints: 0 });
    expect(selfName()).toBe('Mobile browser');
    expect(values.size).toBe(0);
});

test('an existing local name survives reloads and can be changed and cleared without redundant writes', () => {
    const { values, setItem, removeItem } = profile();
    values.set(key, '  Studio  ');
    expect(storedName()).toBe('Studio');
    const name = '桌'.repeat(50);
    expect(saveSelfName(' ' + name + ' ')).toBe(name);
    expect(values.get(key)).toBe(name);
    expect(selfName('桌面浏览器')).toBe(name);
    expect(saveSelfName(name)).toBe(name);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(saveSelfName('  ')).toBe('Desktop browser');
    expect(saveSelfName('')).toBe('Desktop browser');
    expect(removeItem).toHaveBeenCalledTimes(1);
    expect(values.has(key)).toBe(false);
});

test('malformed and unavailable storage fall back locally, while edits surface validation and storage failures', () => {
    const { values } = profile();
    for (const name of ['\n', 'A\u0000B', 'A\u202eB', 'A\u2066B', 'A\u2028B', 'A'.repeat(51)]) {
        values.set(key, name);
        expect(storedName()).toBe('');
        expect(selfName()).toBe('Desktop browser');
        values.set(key, 'Studio');
        expect(() => saveSelfName(name)).toThrow();
        expect(selfName()).toBe('Studio');
    }
    install('localStorage', { getItem() { throw Error('storage unavailable'); } });
    expect(selfName()).toBe('Desktop browser');
    expect(() => saveSelfName('Laptop')).toThrow('storage unavailable');
});
