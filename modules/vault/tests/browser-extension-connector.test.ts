import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { ProtocolAccess } from '../src/comp/extension/protocol-access';
import type { ProtocolUi } from '../src/comp/extension/protocol-ui';
import type { AppModel } from '../src/models/app-model';

const protocol = { init: mock(), cleanup: mock() };
mock.module('../src/comp/extension/protocol-impl', () => ({ ProtocolImpl: protocol }));
mock.module('util/features', () => ({ Features: { isMac: false } }));
mock.module('util/logger', () => ({
    Logger: class {
        static Level = { Info: 1 };
        info() {}
        error() {}
    }
}));

const globals = ['window', 'location', 'localStorage', 'postMessage'] as const;
const originals = globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
const listenerAdds = mock();
const listenerRemoves = mock();
const postMessage = mock();
const unsubscribe = mock();
const access: ProtocolAccess = {
    snapshot: () => ({ open: false, epoch: 0 }),
    assertOpen() {},
    subscribeInvalidation: () => unsubscribe
};
const model = {} as AppModel;
const ui = {} as ProtocolUi;
let connector: typeof import('../src/comp/extension/browser-extension-connector')['BrowserExtensionConnector'];

beforeEach(async () => {
    Object.defineProperties(globalThis, {
        window: { configurable: true, value: { addEventListener: listenerAdds, removeEventListener: listenerRemoves } },
        location: { configurable: true, value: new URL('https://app.example/next.html') },
        localStorage: { configurable: true, value: {} },
        postMessage: { configurable: true, value: postMessage }
    });
    connector = (await import('../src/comp/extension/browser-extension-connector')).BrowserExtensionConnector;
    for (const fn of [protocol.init, protocol.cleanup, listenerAdds, listenerRemoves, postMessage, unsubscribe]) fn.mockClear();
});

afterEach(() => {
    if (connector?.started) connector.stop();
    for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
});

test('a replacement Connect session has one listener and owns its disposal', () => {
    const disposeFirst = connector.init(model, ui, access);
    const disposeSecond = connector.init(model, ui, access);

    expect(listenerAdds).toHaveBeenCalledTimes(2);
    expect(listenerRemoves.mock.calls).toEqual([listenerAdds.mock.calls[0]]);
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    disposeFirst();
    expect(connector.started).toBe(true);
    expect(listenerRemoves).toHaveBeenCalledTimes(1);

    disposeSecond();
    disposeSecond();
    expect(connector.started).toBe(false);
    expect(listenerRemoves.mock.calls).toEqual(listenerAdds.mock.calls);
    expect(unsubscribe).toHaveBeenCalledTimes(2);
    expect(protocol.cleanup).toHaveBeenCalledTimes(2);
});

test('startup failure stops the partial session and allows a subsequent start', () => {
    const failingAccess = { ...access, subscribeInvalidation() { throw new Error('Subscription failed'); } };
    expect(() => connector.init(model, ui, failingAccess)).toThrow('Subscription failed');
    expect(connector.started).toBe(false);
    expect(listenerRemoves.mock.calls).toEqual(listenerAdds.mock.calls);
    expect(protocol.cleanup).toHaveBeenCalledTimes(1);

    const dispose = connector.init(model, ui, access);
    expect(connector.started).toBe(true);
    dispose();
    expect(connector.started).toBe(false);
});

test('a stopped transport can restart while its Core extension is mounted', () => {
    const dispose = connector.init(model, ui, access);
    connector.stop();
    connector.start();
    expect(connector.started).toBe(true);
    expect(listenerRemoves).toHaveBeenCalledTimes(1);
    dispose();
    expect(listenerAdds.mock.calls).toEqual(listenerRemoves.mock.calls);
    expect(() => connector.start()).toThrow('Connector must be initialized');
});

test('starting Connect with an open vault resets a stale restore attempt before announcing access', () => {
    const openAccess: ProtocolAccess = { ...access, snapshot: () => ({ open: true, epoch: 0 }) };
    const dispose = connector.init(model, ui, openAccess);
    expect(postMessage.mock.calls.map(([event]) => event.action)).toEqual(['database-locked', 'database-unlocked']);

    postMessage.mockClear();
    connector.stop();
    expect(postMessage.mock.calls.map(([event]) => event.action)).toEqual(['database-locked']);

    postMessage.mockClear();
    connector.start();
    expect(postMessage.mock.calls.map(([event]) => event.action)).toEqual(['database-locked', 'database-unlocked']);
    dispose();
});
