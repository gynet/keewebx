import { test, expect } from 'bun:test';
import { defaultNetwork, parseServices, readPreferences, serviceFields, savedNetwork } from '../services';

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

test('stored network settings cannot authorize TURN or include credentials', () => {
    const network = defaultNetwork();
    const stored = { enabled: true, network: { ...network, turn: { kind: 'self-hosted', url: 'turn:example.test' } } };
    expect(readPreferences(() => JSON.stringify(stored))).toEqual({ enabled: false, network });
    const extra = { ...network, username: 'temporary', credential: 'do not persist' };
    expect(readPreferences(() => JSON.stringify({ enabled: true, network: extra }))).toEqual({ enabled: true, network });
    expect(savedNetwork(extra)).toEqual(network);
});

test('discovery and STUN reject ambiguous numeric hosts on input and preference reload', () => {
    for (const host of ['127.1', '010.000.000.001', '0x7f000001', '2130706433', '127.0.0.01']) {
        for (const fields of [
            { relays: 'wss://' + host + ':443/ws', stun: '' },
            { relays: 'wss://relay.test', stun: 'stun:' + host }
        ]) {
            expect(() => parseServices(fields)).toThrow();
            const network = { relays: [fields.relays], stun: fields.stun ? [fields.stun] : [] };
            expect(readPreferences(() => JSON.stringify({ enabled: true, network })).enabled).toBe(false);
        }
    }
    const input = { relays: 'wss://192.0.2.4:443/relay\nwss://[::1]/test', stun: 'stun:127.0.0.1:3478' };
    expect(serviceFields(parseServices(input))).toEqual(input);
});
