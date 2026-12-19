import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';
import EventEmitter from 'node:events';
import { nonce } from '@keewebx/crypto';
import { offerId } from '@keewebx/sync/catalog';
import type { ReplicationOptions } from '@keewebx/sync/replication';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { Device, Peer, Removal, VaultState } from '../store';
import type { MemberLabel } from '../member-state';
import type { openCatalog } from '../discovery';

const browser = Object.defineProperties(new EventTarget(), {
    setTimeout: { get: () => globalThis.setTimeout },
    clearTimeout: { get: () => globalThis.clearTimeout }
});
const settings = Object.assign(new EventEmitter(), { disableOfflineStorage: false });
const storage = { getItem: mock((): string | null => null), setItem: mock(() => {}), removeItem: mock(() => {}) };
Object.assign(globalThis, { window: browser, document: new EventTarget(), localStorage: storage });
const network = { relays: ['wss://example.org'], stun: [] };
const identity = { publicKey: nonce() };
const device: Device = { name: 'Phone', key: nonce(), secret: nonce() };
const additional: Device = { name: 'Tablet', key: nonce(), secret: nonce() };
let installed: Device[];
const files = [{ id: 'work', active: true }, { id: 'travel', active: true }] as FileModel[];
const records = new Map<string, VaultState>();
const allowed = () => !settings.disableOfflineStorage;
const guards = new Map<string, ReplicationOptions['guard']>();
const connections = new Map<string, ReplicationOptions['guard'][]>();
interface Session {
    progress: ReplicationOptions['progress'];
    disconnected(): void;
    resumed: number;
    closed: boolean;
}
const sessions = new EventEmitter();
function nextSession(peer: Peer) {
    return new Promise<Session>(resolve => sessions.once(peer.scope + '/' + peer.key, resolve));
}
const reviewHost = mock((_model: AppModel, _file: FileModel, peer: Peer, current: () => void) => ({
    async keepLocal() { await holdWrite; current(); },
    async read() { await holdWrite; current(); return { head: 'saved', pending: peer.pendingHead }; },
    async install() { current(); }
}));
const rooms = new Set<symbol>();
type Hooks = Parameters<typeof openCatalog>[4];
let streaming = false;
const catalogs: {
    key: string; hooks: Hooks; stop: ReturnType<typeof mock>; refresh: ReturnType<typeof mock>;
    probe: ReturnType<typeof mock>; rename: ReturnType<typeof mock>
}[] = [];
mock.module('../discovery', () => ({
    async openCatalog(_model: AppModel, _transport: unknown, _network: unknown, peer: Device, hooks: Hooks) {
        const stop = mock(() => {});
        const refresh = mock(async (_id: string) => {});
        const probe = mock(() => {});
        const rename = mock(async (_name: string) => {});
        catalogs.push({ key: peer.key, hooks, stop, refresh, probe, rename });
        return streaming ? { stop, streaming, refresh, probe, rename } : { stop, probe, rename };
    }
}));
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
    ownsVault: allowed, vaultHost: reviewHost, reviewPlan: async () => ({ apply: async () => new ArrayBuffer(1) }),
    recoveryGuard: (_model: AppModel, _file: FileModel, current: () => void) => current
}));
const retryDelay = mock((_failures: number): number | undefined => undefined);
mock.module('@keewebx/sync/replication', () => ({
    retryDelay,
    replicate({ vault, peer, guard, progress, disconnected }: ReplicationOptions) {
        connections.set(vault, [...(connections.get(vault) ?? []), guard]);
        guards.set(vault, guard);
        const session = { progress, disconnected, resumed: 0, closed: false };
        sessions.emit(vault + '/' + peer, session);
        return {
            async close() { session.closed = true; },
            changed() {},
            resolved() { session.resumed++; progress('syncing'); }
        };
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
const saveDeviceLabel = mock(async (_device: Device, _label: MemberLabel, current: () => boolean) => {
    await holdWrite;
    if (!current()) throw Error('stale pairing');
});
const saveProposedName = mock(async (_device: Device, _name: string, _current: () => boolean) => false);
const scan = mock(async () => [...pending]);
mock.module('../store', () => ({
    cacheDb: async () => ({}),
    state: async (id: string) => structuredClone(records.get(id)),
    grantSecret: async (scope: string) => scope,
    inbox: async (_device: Device, recipient: string) => recipient,
    devices: async () => installed, deviceIdentity: async () => identity,
    removalId: (key: string, vault: string) => key + '/' + vault,
    pendingRemovals: scan, clearRemoval: mock(), hasGrant: mock(), withdraw: mock(),
    removeDevice: mock(), addDevice: mock(), saveDeviceLabel, saveProposedName,
    stopGrants(_store: unknown, _id: string, record: VaultState, scope: string, selected?: Peer) {
        for (const peer of selected ? [selected] : record.peers) {
            peer.paused = true;
            pending.push({ key: peer.key, scope, token: nonce(), expires: Date.now() + 60000 });
        }
    },
    async update(id: string, edit: (record: VaultState, store: { delete(): void }) => void) {
        await holdWrite;
        edit(records.get(id)!, { delete() {} });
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
    installed = [device];
    catalogs.length = 0;
    streaming = false;
    connections.clear();
    sessions.removeAllListeners();
    retryDelay.mockClear();
    guards.clear();
    observers.length = 0;
    publisher.mockClear();
    wakeOutbox.mockClear();
    pending.length = 0;
    scan.mockClear();
    saveProposedName.mockClear();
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

async function waitForCatalog() {
    const deadline = performance.now() + 2000;
    while (!catalogs.length && performance.now() < deadline) await Bun.sleep(1);
    expect(catalogs.length).toBeGreaterThan(0);
    await Promise.resolve();
}

test('headless presence belongs to the app and a silent node keeps a single discovery room', async () => {
    installed = [{ ...device, kind: 'headless' }, additional];
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog();
        expect(catalogs.map(room => room.key)).toEqual([device.key]);
        const { hooks, stop } = catalogs[0];
        clock.advance(120_000);
        expect(stop).not.toHaveBeenCalled();
        hooks.negotiating!();
        hooks.listing();
        hooks.changed({ available: [], ready: true }, new Map());
        const changed = mock(() => {});
        const subscribe = () => sync.headless.observe(device, { changed, received: mock() });
        subscribe()();
        const leave = subscribe();
        expect(changed).toHaveBeenCalledTimes(2);
        expect(catalogs).toHaveLength(1);
        expect(stop).not.toHaveBeenCalled();
        invalidate!();
        expect(hooks.current()).toBe(false);
        expect(stop).toHaveBeenCalledTimes(1);
        expect(changed).toHaveBeenLastCalledWith();
        leave();
    } finally { detach(); }
});

test('a new share and each saved version refresh only the authorized node without an open panel', async () => {
    installed = [{ ...device, kind: 'headless' }, { ...additional, kind: 'headless' }];
    const file = files[0], stamp = file.editSeq;
    records.get(file.id)!.copyGrants = [];
    const opening = nextSession(records.get(file.id)!.peers[0]);
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog();
        for (const room of catalogs) room.hooks.listing();
        file.editSeq = 1;
        clock.advance(2000);
        expect(catalogs).toHaveLength(2);
        await sync.allowCopy(file, device, true);
        expect(catalogs[0].stop).toHaveBeenCalledTimes(1);
        clock.advance(2000);
        await Promise.resolve(); // The newly opened channel has returned to the runtime.
        catalogs[2].hooks.listing();
        file.editSeq++;
        clock.advance(4000);
        expect(catalogs[2].stop).toHaveBeenCalledTimes(1);
        expect(catalogs[1].stop).not.toHaveBeenCalled();
        expect(catalogs.map(room => room.key)).toEqual([device.key, additional.key, device.key, device.key]);
        browser.dispatchEvent(new Event('offline'));
        expect(catalogs.every(room => !room.hooks.current())).toBe(true);
    } finally {
        file.editSeq = stamp;
        detach();
    }
});

test('only a matched headless peer starts the listing deadline and relabeling stops its retry', async () => {
    installed = [{ ...device, kind: 'headless' }];
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog();
        const { hooks, stop } = catalogs[0];
        hooks.negotiating!();
        clock.advance(45_000);
        expect(stop).toHaveBeenCalledTimes(1);
        expect(catalogs).toHaveLength(1);
        clock.advance(6000);
        expect(catalogs).toHaveLength(2);
        installed = [device];
        await sync.labelDevice(device, { kind: 'mobile' });
        expect(catalogs[1].stop).toHaveBeenCalledTimes(1);
        clock.advance(10_000);
        expect(catalogs).toHaveLength(2);
    } finally { detach(); }
});

test('a slow withdrawal cannot reopen the old headless listing on a later app tick', async () => {
    installed = [{ ...device, kind: 'headless' }];
    const sync = profile();
    const held = Promise.withResolvers<void>();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog();
        holdWrite = held.promise;
        const pending = sync.allowCopy(files[0], device, false);
        expect(catalogs[0].hooks.current()).toBe(false);
        clock.advance(6000);
        await Promise.resolve();
        expect(catalogs).toHaveLength(1);
        held.resolve();
        await pending;
        expect(records.get(files[0].id)!.copyGrants).toEqual([]);
        expect(catalogs).toHaveLength(2);
    } finally { held.resolve(); detach(); }
});

test('one Headless channel carries saves, wake probes and exact version receipts without an editor room', async () => {
    streaming = true;
    installed = [{ ...device, kind: 'headless' }];
    const sync = profile();
    const file = files[0], stamp = file.editSeq;
    const id = records.get(file.id)!.copyGrants![0].id;
    const head = nonce(), key = device.key;
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog();
        const { hooks, stop, refresh, probe } = catalogs[0];
        expect(sync.headless.status(key)).toBe('disconnected');
        hooks.negotiating!();
        expect(sync.headless.status(key)).toBe('connecting');
        hooks.listing();
        hooks.changed({ available: [], ready: true }, new Map());
        expect(sync.headless.status(key)).toBe('online');
        expect(sync.headless.confirmed(key, file, head)).toBe(false);
        hooks.stored!(file, head);
        expect(sync.headless.confirmed(key, file, head)).toBe(true);
        expect(sync.headless.confirmed(key, file, nonce())).toBe(false);
        browser.dispatchEvent(new Event('focus'));
        expect(probe).toHaveBeenCalledTimes(1);
        file.editSeq = 5;
        clock.advance(2000);
        expect(refresh).toHaveBeenCalledWith(id);
        expect(sync.headless.confirmed(key, file, head)).toBe(false);
        expect(sync.headless.status(key)).toBe('online');
        expect(stop).not.toHaveBeenCalled();
        clock.advance(35_000);
        expect(sync.headless.status(key)).toBe('disconnected');
        hooks.heartbeat!('ack');
        expect(sync.headless.status(key)).toBe('online');
        expect(sync.headless.confirmed(key, file, head)).toBe(false);
        expect(catalogs).toHaveLength(1);
        expect(connections.size).toBe(0);
        hooks.closed();
        expect(sync.headless.status(key)).toBe('disconnected');
        hooks.heartbeat!('ack');
        hooks.stored!(file, head);
        expect(sync.headless.status(key)).toBe('disconnected');
        expect(sync.headless.confirmed(key, file, head)).toBe(false);
    } finally { file.editSeq = stamp; detach(); }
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
        expect(sync.catalogBusy).toBe(true);
        const other = sync.repairHistory(nonce(), new AbortController().signal);
        const setup = sync.finishCatalog(nonce(), new AbortController().signal);
        job.abort(new Error('canceled by user'));
        await expect(other).rejects.toThrow('catalog operation in progress');
        await expect(setup).rejects.toThrow('catalog operation in progress');
        await expect(pending).rejects.toThrow('canceled by user');
        expect(sync.catalogBusy).toBe(false);
        await expect(sync.repairHistory(device.key, job.signal)).rejects.toThrow('canceled by user');
        expect(sync.catalogBusy).toBe(false);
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

test('adding a second editor leaves the first editor and the storage queue connected', async () => {
    const file = files[0], vault = await scope(file);
    records.get(file.id)!.storageGrants = [{ key: nonce(), scope: vault, grantId: nonce() }];
    installed.push(additional);
    const sync = profile(), detach = sync.attach();
    try {
        const original = await waitForGuard(vault);
        const queue = await waitForObserver(0);
        const version = sync.receiptVersion(file);
        await sync.share(file, additional, true);
        const deadline = Date.now() + 2000;
        while (connections.get(vault)!.length < 2 && Date.now() < deadline) await Bun.sleep(5);
        original('send');
        expect(connections.get(vault)).toHaveLength(2);
        expect(sync.status(file, additional)).toBe('waiting');
        expect(sync.receiptVersion(file)).not.toBe(version);
        expect(queue.signal.aborted).toBe(false);
        expect(observers).toHaveLength(1);
    } finally { detach(); }
});

test('closing the runtime before commit cannot start a new session or lose the existing editor', async () => {
    const file = files[0], vault = await scope(file);
    installed.push(additional);
    const sync = profile(), detach = sync.attach();
    const write = Promise.withResolvers<void>();
    let adding: Promise<void>;
    try {
        const initial = await waitForGuard(vault);
        holdWrite = write.promise;
        adding = sync.share(file, additional, true);
        initial('send');
        await expect(sync.share(file, additional, true)).rejects.toThrow('vault change in progress');
    } finally {
        detach();
        write.resolve();
    }
    await expect(adding).rejects.toThrow('stale device');
    expect(sync.status(file, additional)).toBeUndefined();
    expect(records.get(file.id)!.peers).toHaveLength(1);
    expect(connections.get(vault)).toHaveLength(1);
});

for (const decision of ['keep', 'merge']) {
    test(`${decision} pauses only the reviewed vault and keeps other deliveries running`, async () => {
        const [file, other] = files;
        const peer = records.get(file.id)!.peers[0];
        const sibling = await scope(other);
        records.get(other.id)!.storageGrants = [{ key: nonce(), scope: sibling, grantId: nonce() }];
        const sync = profile(), detach = sync.attach();
        const write = Promise.withResolvers<void>();
        try {
            const previous = await waitForGuard(peer.scope!);
            const connected = await waitForGuard(sibling);
            const queue = await waitForObserver(0);
            const version = sync.receiptVersion(other);
            guards.delete(peer.scope!);
            holdWrite = write.promise;
            const saving = decision === 'keep' ? sync.keepLocal(file, peer, 'saved') :
                sync.resolve(file, peer, 'saved', ['local']);
            const status = sync.status(other, device);
            expect(() => previous('send')).toThrow();
            await expect(sync.keepLocal(file, peer, 'saved')).rejects.toThrow('vault change in progress');
            write.resolve();
            await saving;
            await waitForGuard(peer.scope!);
            expect(status).toBe('waiting');
            connected('send');
            expect(sync.receiptVersion(other)).toBe(version);
            expect(connections.get(sibling)).toHaveLength(1);
            expect(queue.signal.aborted).toBe(false);
            expect(observers).toHaveLength(1);
        } finally { write.resolve(); detach(); }
    });
}

for (const decision of ['keep', 'merge']) {
    test(`${decision} reuses only the waiting review session and resumes after commit`, async () => {
        const file = files[0], peer = records.get(file.id)!.peers[0];
        const opening = nextSession(peer);
        const sync = profile(), detach = sync.attach();
        const write = Promise.withResolvers<void>();
        try {
            const guard = await waitForGuard(peer.scope!);
            const session = await opening;
            session.progress('review');
            holdWrite = write.promise;
            const saving = decision === 'keep' ? sync.keepLocal(file, peer, 'saved') :
                sync.resolve(file, peer, 'saved', ['local']);
            expect(() => guard('apply')).toThrow();
            expect(session.resumed).toBe(0);
            write.resolve();
            await saving;
            expect(session.closed).toBe(false);
            expect(session.resumed).toBe(1);
            expect(sync.status(file, peer)).toBe('syncing');
            guard('send');
            session.progress('confirmed');
            expect(sync.status(file, peer)).toBe('confirmed');
            expect(connections.get(peer.scope!)).toHaveLength(1);
        } finally { write.resolve(); detach(); }
    });
}

test('after resolving one editor, a silent editor retries without interrupting the confirmed session', async () => {
    const [file, other] = files;
    const { peers } = records.get(file.id)!;
    const [reviewer] = peers;
    const late = { ...additional, scope: reviewer.scope, secret: reviewer.secret };
    peers.push(late);
    installed.push(additional);
    records.get(other.id)!.peers = [];
    const opening = Promise.all([nextSession(reviewer), nextSession(late)]);
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        const [first, previous] = await opening;
        first.progress('review');
        clock.advance(55_000);
        const reopening = nextSession(late);
        await sync.resolve(file, reviewer, 'saved', ['local']);
        expect(previous.closed).toBe(true);
        expect(first.resumed).toBe(1);
        first.progress('confirmed');

        // The replacement has its own full opening deadline. The old timer
        // would have fired just five seconds after the merge.
        const silent = await reopening;
        retryDelay.mockReturnValueOnce(3_000);
        clock.advance(59_999);
        expect(silent.closed).toBe(false);
        expect(retryDelay).not.toHaveBeenCalled();
        clock.advance(1);
        expect(silent.closed).toBe(true);
        expect(retryDelay).toHaveBeenCalledWith(1);
        expect(sync.status(file, late)).toBe('waiting');

        // First backoff is three seconds, ending on the next two-second tick.
        const retrying = nextSession(late);
        clock.advance(2_999);
        expect(connections.get(reviewer.scope!)).toHaveLength(3);
        clock.advance(1);
        const retry = await retrying;
        retry.progress('syncing');
        retry.progress('review');
        expect(sync.status(file, late)).toBe('review');
        expect(sync.status(file, reviewer)).toBe('confirmed');
        expect(first.closed).toBe(false);
        expect(connections.get(reviewer.scope!)).toHaveLength(4);
    } finally {
        detach();
    }
});

for (const reason of ['lost', 'stale', 'lock']) {
    test(`a ${reason} review session never receives a resume signal`, async () => {
        const file = files[0], peer = records.get(file.id)!.peers[0];
        const opening = nextSession(peer);
        const sync = profile(), detach = sync.attach();
        const write = Promise.withResolvers<void>();
        try {
            const guard = await waitForGuard(peer.scope!);
            const session = await opening;
            session.progress('review');
            holdWrite = write.promise;
            const saving = sync.resolve(file, peer, reason === 'stale' ? 'old' : 'saved', ['remote']);
            if (reason === 'lost') session.disconnected();
            if (reason === 'lock') invalidate!();
            write.resolve();
            if (reason === 'lost') await saving;
            else await expect(saving).rejects.toThrow('changed');
            expect(session.resumed).toBe(0);
            expect(session.closed).toBe(true);
            expect(() => guard('send')).toThrow();
        } finally { write.resolve(); detach(); }
    });
}

test('a review that cannot open its vault still releases the slot and reconnects', async () => {
    const file = files[0], peer = records.get(file.id)!.peers[0];
    const sync = profile(), detach = sync.attach();
    try {
        await waitForGuard(peer.scope!);
        guards.delete(peer.scope!);
        reviewHost.mockImplementationOnce(() => { throw Error('closed during review'); });
        await expect(sync.resolve(file, peer, 'saved', [])).rejects.toThrow('closed during review');
        await waitForGuard(peer.scope!);
        await sync.keepLocal(file, peer, 'saved');
    } finally { detach(); }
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
            expect(records.get(files[0].id)!.peers[0].scope).toBe(vault);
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

test('renaming this browser reaches active catalogs without interrupting transfers or reopening rooms', async () => {
    installed = [{ ...device, kind: 'headless' }];
    const sync = profile(), detach = sync.attach();
    try {
        await waitForCatalog();
        const room = catalogs[0];
        room.hooks.listing();
        room.hooks.changed({ available: [], ready: true }, new Map());
        const rename = mock(async (_value: string) => {});
        const stop = sync.followNames({ rename });
        const catalog = sync.catalogVersion(), receipt = sync.receiptVersion(files[0]);
        sync.renameSelf('  Studio  ');
        expect(storage.setItem).toHaveBeenCalledWith('deviceSync.localName.v1', 'Studio');
        expect(rename).toHaveBeenCalledWith('Studio');
        expect(room.rename).toHaveBeenCalledWith('Studio');
        stop();
        sync.renameSelf('Work');
        expect(rename).toHaveBeenCalledTimes(1);
        expect(room.rename).toHaveBeenCalledWith('Work');
        expect(room.stop).not.toHaveBeenCalled();
        expect(sync.catalogVersion()).toBe(catalog);
        expect(sync.receiptVersion(files[0])).toBe(receipt);
    } finally { detach(); }
});

test('remote names repaint only when committed on a still-current session', async () => {
    const sync = profile(), detach = sync.attach();
    try {
        const revision = sync.deviceNameVersion;
        await sync.proposed(device, 'Old', () => false);
        expect(saveProposedName).not.toHaveBeenCalled();
        await sync.proposed(device, 'Unchanged', () => true);
        expect(sync.deviceNameVersion).toBe(revision);
        let current = true;
        saveProposedName.mockImplementationOnce(async () => { current = false; return true; });
        await sync.proposed(device, 'Late', () => current);
        expect(sync.deviceNameVersion).toBe(revision);
        saveProposedName.mockResolvedValueOnce(true);
        await sync.proposed(device, 'Updated', () => true);
        expect(sync.deviceNameVersion).toBe(revision + 1);
    } finally { detach(); }
});

test('editing aliases refreshes only names and keeps the catalog and vault receipts current', async () => {
    const sync = profile();
    const detach = sync.attach();
    try {
        const catalog = sync.catalogVersion(), receipt = sync.receiptVersion(files[0]);
        const previous = sync.deviceNameVersion;
        await sync.labelDevice(device, { name: '  Pocket  ' });
        expect(saveDeviceLabel).toHaveBeenCalledWith(device, { name: 'Pocket' }, expect.any(Function));
        expect(sync.deviceNameVersion).toBe(previous + 1);
        await sync.labelDevice(device, { name: '  ' });
        expect(saveDeviceLabel).toHaveBeenCalledWith(device, { name: '' }, expect.any(Function));
        expect(sync.deviceNameVersion).toBe(previous + 2);
        expect(sync.catalogVersion()).toBe(catalog);
        expect(sync.receiptVersion(files[0])).toBe(receipt);
    } finally { detach(); }
});

test('editing the device type does not restart sync and a late write is refused after lock', async () => {
    const sync = profile();
    const detach = sync.attach();
    try {
        const version = sync.catalogVersion();
        const names = sync.deviceNameVersion;
        await sync.labelDevice(device, { kind: 'mobile' });
        expect(sync.catalogVersion()).toBe(version);
        expect(sync.deviceNameVersion).toBe(names);
        expect(saveDeviceLabel).toHaveBeenCalledWith(device, { kind: 'mobile' }, expect.any(Function));
        let release!: () => void;
        holdWrite = new Promise(resolve => { release = resolve; });
        const pending = sync.labelDevice(device, { name: 'Phone' });
        invalidate!();
        release();
        await expect(pending).rejects.toThrow('stale pairing');
        expect(sync.deviceNameVersion).toBe(names);
    } finally { detach(); }
});
