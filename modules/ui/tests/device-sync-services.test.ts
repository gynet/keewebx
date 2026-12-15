import { test, expect } from 'bun:test';
import { defaultNetwork, parseServices, readPreferences, serviceFields } from '../src/extensions/core/device-sync/services';

test('first start, storage denial and corrupt settings cannot enable public services', () => {
    const paused = { enabled: false, network: defaultNetwork() };
    for (const value of [null, '', 'null', '{', 'true', '{"enabled":true}', '{"enabled":true,"network":{"relays":[],"stun":[]}}']) {
        expect(readPreferences(() => value)).toEqual(paused);
    }
    expect(readPreferences(() => { throw Error('Storage denied'); })).toEqual(paused);
    expect(readPreferences(() => JSON.stringify({ enabled: 'true', network: defaultNetwork() }))).toEqual(paused);
});

test('client choices round trip without supplementing empty STUN or custom relay lists', () => {
    for (const network of [
        defaultNetwork(),
        { relays: ['wss://relay.damus.io', 'wss://nos.lol'], stun: ['stun:stun.l.google.com:19302'] },
        { relays: ['wss://custom.test/subpath'], stun: [] },
        { relays: ['wss://one.test', 'wss://two.test'], stun: ['stun:lan.test:3478'] }
    ]) {
        expect(parseServices(serviceFields(network))).toEqual(network);
        for (const enabled of [false, true]) {
            const saved = { enabled, network };
            expect(readPreferences(() => JSON.stringify(saved))).toEqual(saved);
        }
    }
    expect(parseServices({ relays: '  wss://one.test\r\n\twss://two.test ', stun: '  \n' }))
        .toEqual({ relays: ['wss://one.test', 'wss://two.test'], stun: [] });
});

test('reject a whole invalid service list and keep the preset independent of edits', () => {
    const initial = defaultNetwork();
    const changed = defaultNetwork();
    changed.relays.pop();
    changed.stun.length = 0;
    expect(defaultNetwork()).toEqual(initial);
    for (const fields of [
        { relays: '  ', stun: '' },
        { relays: 'wss://secure.test\nws://invalid.test', stun: '' },
        { relays: 'wss://secure.test', stun: 'stun:one.test\nturn:two.test' }
    ]) expect(() => parseServices(fields)).toThrow();
});
