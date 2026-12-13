import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { Events } from 'framework/events';
import type { ProtocolAccess } from 'vault/extensions/core/connect/protocol-access';
import type { ProtocolUi } from 'vault/extensions/core/connect';
import type { AppModel } from '../src/models/app-model';

const protocol = {
    init: mock(), cleanup: mock(),
    sessions: [] as Array<{ clientId: string }>,
    approvals: { identities: [] },
    setClientPermissions: mock(), deleteConnection: mock(), forgetApproval: mock(), forgetLegacyApproval: mock()
};
mock.module('vault/extensions/core/connect/protocol-impl', () => ({ ProtocolImpl: protocol }));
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
let connector: typeof import('vault/extensions/core/connect/browser-extension-connector')['BrowserExtensionConnector'];

beforeEach(async () => {
    Object.defineProperties(globalThis, {
        window: { configurable: true, value: { addEventListener: listenerAdds, removeEventListener: listenerRemoves } },
        location: { configurable: true, value: new URL('https://app.example/next.html') },
        localStorage: { configurable: true, value: {} },
        postMessage: { configurable: true, value: postMessage }
    });
    connector = (await import('vault/extensions/core/connect/browser-extension-connector')).BrowserExtensionConnector;
    for (const fn of [protocol.init, protocol.cleanup, listenerAdds, listenerRemoves, postMessage, unsubscribe]) fn.mockClear();
});

afterEach(() => {
    if (connector?.started) connector.stop();
    for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
});

test('the public server binds access to the supplied model and releases it on disposal', async () => {
    const { startConnectServer } = await import('vault/extensions/core/connect');
    let open = false;
    const app = { files: { hasOpenFiles: () => open } } as unknown as AppModel;
    const before = Events.listenerCount('file-opened');
    const dispose = startConnectServer(app, ui);
    expect(protocol.init.mock.calls[0][0]).toMatchObject({ appModel: app, ui });
    open = true;
    Events.emit('file-opened');
    expect(postMessage.mock.calls.map(([event]) => event.action)).toEqual(['database-locked', 'database-unlocked']);
    dispose();
    expect(Events.listenerCount('file-opened')).toBe(before);
    expect(connector.started).toBe(false);
});

test('session management follows the active protocol without starting the server', async () => {
    const { createExtensionSessionsApi } = await import('vault/extensions/core/connect');
    const app = { files: [] } as unknown as AppModel;
    const api = createExtensionSessionsApi(app);
    const changed = mock();
    const unsubscribe = api.subscribe(changed);
    expect(api.getSnapshot()).toEqual([]);
    protocol.sessions = [{ clientId: 'client' }];
    Events.emit('browser-extension-sessions-changed');
    expect(api.getSnapshot()).toEqual(protocol.sessions);
    expect(api.getApprovals()).toEqual(protocol.approvals);
    unsubscribe();
    Events.emit('browser-extension-sessions-changed');
    expect(changed).toHaveBeenCalledTimes(1);

    api.setPermissions('client', { canList: false });
    api.disconnect(1);
    api.forgetApproval('identity');
    api.forgetLegacyApproval();
    expect(protocol.setClientPermissions).toHaveBeenCalledWith('client', { canList: false });
    expect(protocol.deleteConnection).toHaveBeenCalledWith(1);
    expect(protocol.forgetApproval).toHaveBeenCalledWith('identity');
    expect(protocol.forgetLegacyApproval).toHaveBeenCalledTimes(1);
    expect(protocol.init).not.toHaveBeenCalled();

    const { getSessionAccess } = await import('comp/app/session-access');
    getSessionAccess(app).beginSecuring();
    expect(() => api.setPermissions('client', { canList: true })).toThrow('access-denied');
    expect(() => api.disconnect(1)).toThrow('access-denied');
    expect(() => api.forgetApproval('identity')).toThrow('access-denied');
    expect(() => api.forgetLegacyApproval()).toThrow('access-denied');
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
