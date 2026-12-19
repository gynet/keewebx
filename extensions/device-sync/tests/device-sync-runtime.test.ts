import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { nonce } from '@keewebx/crypto';
import { offerId } from '@keewebx/sync/catalog';
import type { ReplicationOptions } from '@keewebx/sync/replication';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { Device, Peer, Removal, VaultState } from '../store';

const browser = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
const settings = Object.assign(new EventEmitter(), { disableOfflineStorage: false });
const storage = { getItem: mock((): string | null => null), setItem: mock(() => {}), removeItem: mock(() => {}) };
Object.assign(globalThis, { window: browser, document: new EventTarget(), localStorage: storage });
const network = { relays: ['wss://example.org'], stun: [] };
const identity = { publicKey: nonce() };
const device: Device = { name: 'Phone', key: nonce(), secret: nonce() };
const files = [{ id: 'work', active: true }, { id: 'travel', active: true }] as FileModel[];
const records = new Map<string, VaultState>();
const allowed = () => !settings.disableOfflineStorage;
const guards = new Map<string, ReplicationOptions['guard']>();
const rooms = new Set<symbol>();
const pending: Removal[] = [];
let holdWrite: Promise<void> | undefined;
let invalidate: (() => void) | undefined;

type Delivery = (peerKey: string) => Promise<void>;
const observers: { fileId: string; vaultId: string; signal: AbortSignal; deliver: Delivery }[] = [];
const wakeOutbox = mock(async () => {});
const publisher = mock(async (_db: unknown, _fileId: string, _owner: string,
    _link: { vaultId: string; peer: { key: string }; signal: AbortSignal }) => ({ wake: wakeOutbox }));
mock.module('../revisions/publisher', () => ({ browserRevisionPublisher: publisher }));
mock.module('../revisions/resume', () => ({
    observeOutbox(_db: unknown, fileId: string, vaultId: string, signal: AbortSignal, deliver: Delivery) {
        observers.push({ fileId, vaultId, signal, deliver });
    }
}));

mock.module('app/vault-sync-host', () => ({ isWritableLocalVault: allowed, vaultRoot: (file: FileModel) => file.id }));
mock.module('comp/app/session-access', () => ({
    getSessionAccess: () => ({
        state: 'open',
        subscribeInvalidation(listener: () => void) {
            invalidate = listener;
            return () => { invalidate = undefined; };
        }
    })
}));
mock.module('../host', () => ({
    allowed, canManageDevices: allowed, canPairDevice: allowed, eligible: allowed, clean: allowed,
    ownsVault: allowed, vaultHost: mock(), reviewPlan: mock(),
    recoveryGuard: (_model: AppModel, _file: FileModel, current: () => void) => current
}));
mock.module('@keewebx/sync/replication', () => ({
    retryDelay: () => undefined,
    replicate({ vault, guard }: ReplicationOptions) {
        guards.set(vault, guard);
        return { close() {}, changed() {} };
    }
}));
mock.module('@keewebx/p2p/browser', () => ({
    trystero: {
        open() {
            const room = Symbol();
            rooms.add(room);
            return { async send() {}, async close() { rooms.delete(room); } };
        }
    }
}));
const saveDeviceKind = mock(async (_device: Device, _kind: string, current: () => boolean) => {
    await holdWrite;
    if (!current()) throw Error('stale pairing');
});
const scan = mock(async () => [...pending]);
mock.module('../store', () => ({
    cacheDb: async () => ({}),
    state: async (id: string) => structuredClone(records.get(id)),
    grantSecret: async (scope: string) => scope, removalId: mock(),
    inbox: async (_device: Device, recipient: string) => recipient,
    devices: async () => [device], deviceIdentity: async () => identity,
    pendingRemovals: scan, clearRemoval: mock(), hasGrant: mock(), withdraw: mock(),
    removeDevice: mock(), addDevice: mock(), saveDeviceKind,
    stopGrants(_store: unknown, _id: string, record: VaultState, scope: string, selected?: Peer) {
        for (const peer of selected ? [selected] : record.peers) {
            peer.paused = true;
            pending.push({ key: peer.key, scope, token: nonce(), expires: Date.now() + 60000 });
        }
    },
    async update(id: string, edit: (record: VaultState) => void) {
        await holdWrite;
        edit(records.get(id)!);
    }
}));
const { runtime } = await import('../runtime');
const { scope } = await import('../enrollment');
function profile() {
    return runtime({ files, settings, fileInfos: { get: () => undefined } } as unknown as AppModel);
}
function turnInput() {
    return {
        kind: 'self-hosted' as const, url: 'turn:example.org?transport=udp',
        username: String(Math.floor(Date.now() / 1000) + 180), credential: btoa('synthetic-test-value')
    };
}
async function waitForRooms(count: number) {
    const deadline = Date.now() + 2000;
    while (rooms.size !== count && Date.now() < deadline) await Bun.sleep(5);
    expect(rooms.size).toBe(count);
}
// The profile listener can open before replication starts for a given vault.
async function waitForGuard(vault: string) {
    const deadline = Date.now() + 2000;
    while (!guards.has(vault) && Date.now() < deadline) await Bun.sleep(5);
    const guard = guards.get(vault);
    expect(guard).toBeDefined();
    return guard!;
}

beforeEach(async () => {
    guards.clear();
    observers.length = 0;
    publisher.mockClear();
    wakeOutbox.mockClear();
    pending.length = 0;
    scan.mockClear();
    holdWrite = undefined;
    settings.disableOfflineStorage = false;
    storage.getItem.mockImplementation(() => JSON.stringify({ enabled: true, network }));
    storage.setItem.mockImplementation(() => {});
    storage.removeItem.mockImplementation(() => {});
    for (const file of files) {
        const vault = await scope(file);
        records.set(file.id, {
            peers: [{ ...device, secret: vault, scope: vault }],
            copyGrants: [{ key: device.key, id: await offerId(device, file.id), sync: true }]
        });
    }
});
afterEach(() => {
    expect(rooms.size).toBe(0);
    expect(settings.listenerCount('change')).toBe(0);
});

test('management is local until requested and expires on lock, replacement or storage policy change', async () => {
    const sync = profile();
    const detach = sync.attach();
    try {
        await waitForRooms(1);
        const first = await sync.manageNetwork();
        const next = await sync.manageNetwork();
        expect(first.signal.aborted).toBe(true);
        await expect(first.open()).rejects.toThrow('network session closed');
        expect(next.signal.aborted).toBe(false);
        expect(rooms.size).toBe(1);
        invalidate!();
        expect(next.signal.aborted).toBe(true);
        const current = await sync.manageNetwork();
        settings.disableOfflineStorage = true;
        settings.emit('change');
        expect(current.signal.aborted).toBe(true);
        await expect(sync.manageNetwork()).rejects.toThrow('management unavailable');
    } finally { detach(); }
});

test('a second device cannot supersede pending history repair and cancel releases the slot', async () => {
    const sync = profile();
    const detach = sync.attach();
    const job = new AbortController();
    try {
        const pending = sync.repairHistory(device.key, job.signal);
        expect(sync.repairingHistory).toBe(true);
        const other = sync.repairHistory(nonce(), new AbortController().signal);
        job.abort(new Error('canceled by user'));
        await expect(other).rejects.toThrow('history repair in progress');
        await expect(pending).rejects.toThrow('canceled by user');
        expect(sync.repairingHistory).toBe(false);
        await expect(sync.repairHistory(device.key, job.signal)).rejects.toThrow('canceled by user');
        expect(sync.repairingHistory).toBe(false);
    } finally { detach(); }
});

test('a superseded or detached management request cannot open a session after an asynchronous read', async () => {
    const sync = profile();
    const detach = sync.attach();
    try {
        const superseded = sync.manageNetwork();
        const latest = sync.manageNetwork();
        await expect(superseded).rejects.toThrow('management unavailable');
        const active = await latest;
        expect(active.signal.aborted).toBe(false);
        const pending = sync.manageNetwork();
        sync.refresh();
        await expect(pending).rejects.toThrow('management unavailable');
        expect(active.signal.aborted).toBe(true);
    } finally { detach(); }
    await expect(sync.manageNetwork()).rejects.toThrow('management unavailable');
});

test('withdrawal suspends the selected vault before persistence and wakes idle notice delivery', async () => {
    const sync = profile();
    const detach = sync.attach();
    try {
        await waitForRooms(1);
        const guard = await waitForGuard(await scope(files[0]));
        const sibling = await waitForGuard(await scope(files[1]));
        expect(rooms.size).toBe(1);
        expect(scan).toHaveBeenCalledTimes(1);
        guard('send');
        let commit!: () => void;
        holdWrite = new Promise<void>(resolve => { commit = resolve; });
        const withdrawal = sync.allowCopy(files[0], device, false);
        expect(() => guard('send')).toThrow();
        expect(() => guard('apply')).toThrow();
        sibling('send');
        commit();
        await withdrawal;
        await waitForRooms(2);
        expect(scan).toHaveBeenCalledTimes(2);
        expect(pending).toHaveLength(1);
        expect(rooms.size).toBe(2);
        sibling('apply');
        expect(() => guard('send')).toThrow();
    } finally { detach(); }
});

test('pausing from a conflict revokes the channel before device lookup and rejects an old pairing', async () => {
    const sync = profile();
    const detach = sync.attach();
    const file = files[0], peer = records.get(file.id)!.peers[0];
    try {
        await waitForRooms(1);
        const guard = await waitForGuard(peer.scope!);
        guard('send');
        const stale = sync.pause(file, { ...peer, secret: nonce() });
        expect(() => guard('send')).toThrow();
        await expect(stale).rejects.toThrow('stale pairing');
        expect(peer.paused).toBeUndefined();
        expect(pending).toHaveLength(0);
        await expect(sync.pause(file, { ...peer, grantId: nonce() })).rejects.toThrow('stale grant');
        expect(peer.paused).toBeUndefined();
        expect(pending).toHaveLength(0);
        await sync.pause(file, peer);
        expect(peer.paused).toBe(true);
        expect(pending).toHaveLength(1);
    } finally { detach(); }
});

test('policy denial immediately ends pairing, notice listeners and the temporary TURN grant', async () => {
    const sync = profile();
    const detach = sync.attach();
    try {
        sync.allowTurn(turnInput());
        const grant = sync.turn!;
        const failed = mock(() => {});
        await sync.request(undefined, 'Test', {
            current: () => true, invite() {}, compare() {}, paired() {}, retrying() {}, failed
        });
        await waitForRooms(3);
        settings.disableOfflineStorage = true;
        settings.emit('change');
        expect(grant.signal.aborted).toBe(true);
        expect(failed).toHaveBeenCalledWith('interrupted');
        expect(rooms.size).toBe(0);
        browser.dispatchEvent(new Event('online'));
        expect(rooms.size).toBe(0);
        settings.disableOfflineStorage = false;
        settings.emit('change');
        await waitForRooms(1);
        expect(sync.turn).toBeUndefined();
    } finally { detach(); }
});

test('offline cancels both invitation rooms and reconnect starts only authorized listeners', async () => {
    const sync = profile();
    const detach = sync.attach();
    const failed = mock(() => {});
    const events = { current: () => true, invite() {}, compare() {}, paired() {}, retrying() {}, failed };
    try {
        await sync.request(undefined, 'Test', events);
        await waitForRooms(3);
        browser.dispatchEvent(new Event('offline'));
        expect(rooms.size).toBe(0);
        expect(failed).toHaveBeenCalledTimes(1);
        browser.dispatchEvent(new Event('online'));
        await waitForRooms(1);
        const next = await sync.request(undefined, 'Test', events);
        expect(rooms.size).toBe(3);
        next.stop();
    } finally { detach(); }
});

test('a failed pause write falls back to deletion or reports a tab-only pause', () => {
    storage.setItem.mockImplementation(() => { throw Error('quota'); });
    const cleared = profile();
    storage.removeItem.mockImplementation(() => { storage.getItem.mockImplementation(() => null); });
    cleared.configure(false, network);
    expect(cleared.temporaryPause).toBe(false);
    expect(profile().config.enabled).toBe(false);
    storage.getItem.mockImplementation(() => JSON.stringify({ enabled: true, network }));
    storage.removeItem.mockImplementation(() => { throw Error('denied'); });
    const blocked = profile();
    blocked.configure(false, network);
    expect(blocked.config.enabled).toBe(false);
    expect(blocked.temporaryPause).toBe(true);
    expect(profile().config.enabled).toBe(true);
});

test('legacy grants migrate once after unlock without changing a paused sibling', async () => {
    const active = records.get(files[0].id)!.peers[0];
    const sibling = records.get(files[1].id)!.peers[0];
    sibling.paused = true;
    delete active.scope;
    const vault = await scope(files[0]);
    let generation: string | undefined;
    for (let i = 0; i < 2; i++) {
        guards.clear();
        const detach = profile().attach();
        try {
            await waitForGuard(vault);
            expect(active.scope).toBe(vault);
            expect(active.grantId).toMatch(/^[a-f0-9]{64}$/);
            generation ??= active.grantId;
            expect(active.grantId).toBe(generation);
            expect(sibling.grantId).toBeUndefined();
            expect(guards.has(sibling.scope!)).toBe(false);
        } finally { detach(); }
    }
});

async function waitForObserver(index: number) {
    const deadline = Date.now() + 2000;
    while (observers.length <= index && Date.now() < deadline) await Bun.sleep(5);
    expect(observers).toHaveLength(index + 1);
    return observers[index];
}

test('normal vault peers do not start an outbox observer or publisher', async () => {
    const detach = profile().attach();
    try {
        await waitForRooms(1);
        // The profile listener can be ready while individual vault reads
        // are still pending. Wait for both before asserting no outbox work.
        const deadline = Date.now() + 2000;
        while (guards.size < files.length && Date.now() < deadline) await Bun.sleep(5);
        expect(guards.size).toBe(files.length);
        expect(observers).toHaveLength(0);
        expect(publisher).not.toHaveBeenCalled();
    } finally { detach(); }
});

test('only a configured vault wakes its publisher and stale observers cannot resume after offline or detach', async () => {
    const file = files[0];
    const vault = await scope(file);
    records.set(file.id, {
        peers: [], storageGrants: [{ key: device.key, scope: vault, grantId: nonce() }]
    });
    const sync = profile();
    const detach = sync.attach();
    let last: (typeof observers)[number] | undefined;
    try {
        const first = await waitForObserver(0);
        expect(first.fileId).toBe(file.id);
        expect(first.vaultId).toBe(vault);
        expect(first.signal.aborted).toBe(false);
        expect(publisher).not.toHaveBeenCalled();
        await first.deliver(device.key);
        expect(publisher).toHaveBeenCalledTimes(1);
        const [, id, , link] = publisher.mock.calls[0];
        expect(id).toBe(file.id);
        expect(link.vaultId).toBe(vault);
        expect(link.peer.key).toBe(device.key);
        expect(wakeOutbox).toHaveBeenCalledTimes(1);

        browser.dispatchEvent(new Event('offline'));
        expect(first.signal.aborted).toBe(true);
        expect(link.signal.aborted).toBe(true);
        browser.dispatchEvent(new Event('online'));
        last = await waitForObserver(1);
        expect(last.signal).not.toBe(first.signal);
        expect(last.signal.aborted).toBe(false);
        await expect(first.deliver(device.key)).rejects.toThrow('inactive outbox');
        expect(publisher).toHaveBeenCalledTimes(1);
        expect(wakeOutbox).toHaveBeenCalledTimes(1);
        await last.deliver(device.key);
        expect(publisher).toHaveBeenCalledTimes(2);
        expect(wakeOutbox).toHaveBeenCalledTimes(2);
    } finally { detach(); }

    expect(last.signal.aborted).toBe(true);
    await expect(last.deliver(device.key)).rejects.toThrow('inactive outbox');
    expect(publisher).toHaveBeenCalledTimes(2);
    expect(wakeOutbox).toHaveBeenCalledTimes(2);
});

test('going offline during outbox startup leaves pending work for a future session', async () => {
    const file = files[0];
    records.set(file.id, {
        peers: [], storageGrants: [{ key: device.key, scope: await scope(file), grantId: nonce() }]
    });
    const opening = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    publisher.mockImplementationOnce(async () => {
        opening.resolve();
        await release.promise;
        return { wake: wakeOutbox };
    });
    const detach = profile().attach();
    try {
        const initial = await waitForObserver(0);
        const pending = initial.deliver(device.key);
        await opening.promise;
        browser.dispatchEvent(new Event('offline'));
        release.resolve();
        await expect(pending).rejects.toThrow('inactive outbox');
        expect(wakeOutbox).not.toHaveBeenCalled();
    } finally { detach(); }
});

test('editing the device type does not restart sync and a late write is refused after lock', async () => {
    const sync = profile();
    const detach = sync.attach();
    try {
        const version = sync.catalogVersion();
        await sync.labelDevice(device, 'mobile');
        expect(sync.catalogVersion()).toBe(version);
        expect(saveDeviceKind).toHaveBeenCalledWith(device, 'mobile', expect.any(Function));
        let release!: () => void;
        holdWrite = new Promise(resolve => { release = resolve; });
        const pending = sync.labelDevice(device, 'desktop');
        invalidate!();
        release();
        await expect(pending).rejects.toThrow('stale pairing');
    } finally { detach(); }
});
