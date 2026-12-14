import { test, expect, mock, beforeEach } from 'bun:test';
import { CryptoEngine, Kdbx, Credentials, ProtectedValue } from 'kdbxweb';
import { argon2 } from '../../db/test/test-support/argon2';
import type { AppModel } from '../../vault/src/models/app-model';
import type { FileModel } from '../../vault/src/models/file-model';
import type { VaultState } from '../src/extensions/core/device-sync/store';
import { offerId } from '../../vault/src/comp/device-sync/catalog';
import { nonce, hash } from '../../vault/src/comp/device-sync/identity';

CryptoEngine.setArgon2Impl(argon2);
const browser = { isSecureContext: true, RTCPeerConnection: class {}, top: {} };
browser.top = browser;
Object.assign(globalThis, { window: browser });
const access = { state: 'open', epoch: 1, isCurrent(epoch: number) { return this.epoch === epoch; } };
let draft = '', disk: ArrayBuffer, record: VaultState;
let beforeCommit: () => void;
const cache = { enabled: true };
mock.module('storage', () => ({ Storage: { cache } }));
mock.module('comp/app/session-access', () => ({ getSessionAccess: () => access }));
mock.module('../src/pending-drafts', () => ({ blocksVaultReplacement: (file: string) => draft === file }));
mock.module('../src/extensions/core/device-sync/store', () => ({
    devices: mock(),
    grantSecret: mock(), removalId: mock(),
    deviceIdentity: mock(),
    state: async () => structuredClone(record),
    saved: async () => disk.slice(0),
    async update(_id: string, edit: (value: VaultState) => void, expected: ArrayBuffer, next?: ArrayBuffer, guard?: () => void) {
        const staged = structuredClone(record);
        if (await hash(disk) !== await hash(expected)) throw Error('stale disk');
        edit(staged);
        beforeCommit();
        guard?.();
        record = staged;
        if (next) disk = next;
    }
}));
const { allowed, canManageDevices, canPairDevice, clean, eligible, vaultHost, reviewPlan } = await import('../src/extensions/core/device-sync/host');
const { listShared } = await import('../src/extensions/core/device-sync/discovery');

function modelFixture() {
    const file = { id: 'personal', active: true, editSeq: 7, set(update: object) { Object.assign(this, update); },
        reload: mock(() => {}), setOpenFile() {}, getLocalEditState() {} } as unknown as FileModel;
    const info = { cacheInvalid: false, set() {} };
    const settings = { canSaveTo: true, canOpen: true, canOpenSettings: true, canOpenStorage: true, disableOfflineStorage: false };
    const files = [file];
    Object.assign(files, {
        get: (id: string) => files.find(f => f.id === id),
        hasOpenFiles: () => files.some(f => f.active)
    });
    const fileInfos = { length: 1, get: () => info, save() {} };
    const model = { files, fileInfos, settings } as unknown as AppModel;
    return { model, file, files, info, fileInfos, settings };
}
async function sharedFixture() {
    const fixture = modelFixture();
    const { file } = fixture;
    file.name = 'Personal.KDBX';
    file.db = Kdbx.create(new Credentials(null), 'Personal');
    const device = { key: nonce(), secret: nonce(), name: 'Phone' };
    const id = await offerId(device, file.db.getDefaultGroup().uuid.id);
    record = { peers: [], copyGrants: [{ key: device.key, id }] };
    return { ...fixture, device, id };
}
async function hostFixture() {
    const f = modelFixture();
    const credentials = new Credentials(ProtectedValue.fromString('test'));
    const db = Kdbx.create(credentials, 'Personal');
    db.createEntry(db.getDefaultGroup()).fields.set('Title', 'Original');
    disk = await db.save();
    f.file.db = await Kdbx.load(disk.slice(0), credentials);
    const pair = { key: nonce(), secret: nonce(), name: 'Phone' };
    record = { peers: [pair] };
    const host = vaultHost(f.model, f.file, pair, () => {});
    const local = await host.read();
    db.getDefaultGroup().entries[0].fields.set('Title', 'Phone edit');
    const remote = await db.save();
    return { ...f, host, local, remote, credentials, pair };
}
beforeEach(() => {
    browser.isSecureContext = cache.enabled = true;
    browser.top = browser;
    access.epoch = 1;
    access.state = 'open';
    beforeCommit = () => {};
    draft = '';
});

test('embedded, insecure and policy-restricted contexts deny transfers', () => {
    const { model, settings } = modelFixture();
    expect(allowed(model)).toBe(true);
    for (const setting of ['canOpen', 'canSaveTo', 'canOpenSettings', 'canOpenStorage', 'disableOfflineStorage'] as const) {
        settings[setting] = !settings[setting];
        expect(allowed(model)).toBe(false);
        settings[setting] = !settings[setting];
    }
    browser.top = {};
    expect(allowed(model)).toBe(false);
    browser.top = browser;
    browser.isSecureContext = false;
    expect(allowed(model)).toBe(false);
    browser.isSecureContext = true;
    cache.enabled = false;
    expect(allowed(model)).toBe(false);
});
test('device management allows a blank profile but requires unlocking a remembered vault', () => {
    const { model, files, file, fileInfos } = modelFixture();
    files.length = fileInfos.length = 0;
    expect(canManageDevices(model)).toBe(true);
    fileInfos.length = 1;
    expect(canPairDevice(model)).toBe(true);
    expect(canManageDevices(model)).toBe(false);
    for (const phase of ['securing', 'recovery-required', 'closed']) {
        access.state = phase;
        expect(canPairDevice(model)).toBe(false);
    }
    access.state = 'open';
    files.push(file);
    expect(canManageDevices(model)).toBe(true);
    file.active = false;
    expect(canManageDevices(model)).toBe(false);
    file.active = true;
    access.state = 'securing';
    expect(canManageDevices(model)).toBe(false);
});
test('a demo alone cannot authorize device management', () => {
    const { model, file, fileInfos } = modelFixture();
    fileInfos.length = 0;
    file.demo = true;
    expect(canManageDevices(model)).toBe(false);
});
test('disabled offline storage blocks discovery and device management, even on a blank profile', async () => {
    const { model, files, fileInfos, settings, device } = await sharedFixture();
    settings.disableOfflineStorage = true;
    expect(canManageDevices(model)).toBe(false);
    expect((await listShared(model, device)).offers).toEqual([]);
    files.length = fileInfos.length = 0;
    expect(canManageDevices(model)).toBe(false);
});
test('an old name-only grant does not grant access to a copy', async () => {
    const { model, device, id } = await sharedFixture();
    record = Object.assign({ peers: [] }, { visibleTo: [{ key: device.key, id }] });
    expect((await listShared(model, device)).offers).toEqual([]);
});

test('listShared requires the device key and offer ID together in an explicit copy grant', async () => {
    const { model, file, device, id } = await sharedFixture();
    const other = { key: nonce(), secret: nonce(), name: device.name };
    const otherId = await offerId(other, file.db.getDefaultGroup().uuid.id);
    expect((await listShared(model, device)).offers).toEqual([{ id, name: 'Personal' }]);
    expect((await listShared(model, other)).offers).toEqual([]);
    record = { peers: [device] };
    expect((await listShared(model, device)).offers).toEqual([]);
    record.copyGrants = [{ key: other.key, id }, { key: device.key, id: otherId }];
    expect((await listShared(model, device)).offers).toEqual([]);
});
test('listShared does not transfer copy access to a replacement database under the same file ID', async () => {
    const { model, file, device } = await sharedFixture();
    file.db = Kdbx.create(new Credentials(null), 'Personal');
    const id = await offerId(device, file.db.getDefaultGroup().uuid.id);
    const { files, offers } = await listShared(model, device);
    expect(files.get(id)).toBe(file);
    expect(offers).toEqual([]);
    record.copyGrants = [{ key: device.key, id }];
    expect((await listShared(model, device)).offers).toEqual([{ id, name: 'Personal' }]);
});
test('received vaults match the owner but cannot be offered back or forwarded, even with stale grants', async () => {
    const { model, file, info, device, id } = await sharedFixture();
    Object.assign(info, { shareSource: { id, owner: nonce() } });
    file.name = 'Renamed';
    const tablet = { key: nonce(), secret: nonce(), name: 'Tablet' };
    const other = await offerId(tablet, file.db.getDefaultGroup().uuid.id);
    expect(other).not.toBe(id);
    record.copyGrants!.push({ key: tablet.key, id: other });
    const local = await listShared(model, device);
    expect(local.files.get(id)).toBe(file);
    expect(local.offers).toEqual([]);
    expect((await listShared(model, tablet)).offers).toEqual([]);
});

test('listShared excludes linked and WebDAV files even with a matching grant', async () => {
    const { model, file, device } = await sharedFixture();
    for (const storage of ['local-file', 'webdav']) {
        file.storage = storage;
        const { files, offers } = await listShared(model, device);
        expect(files.size).toBe(0);
        expect(offers).toEqual([]);
    }
});
test('listShared suppresses ambiguous roots even when only one copy is clean', async () => {
    const { model, files, file, device, id } = await sharedFixture();
    const copy = Object.assign(modelFixture().file, { id: 'copy', name: 'Copy', db: file.db });
    files.push(copy);
    for (const dirty of [false, true]) {
        copy.dirty = dirty;
        const result = await listShared(model, device);
        expect([...result.duplicates]).toEqual([id]);
        expect(result.offers).toEqual([]);
    }
});
test('listShared withholds vaults with a stale cache, unsaved changes or a draft', async () => {
    const { model, file, info, device } = await sharedFixture();
    info.cacheInvalid = true;
    expect((await listShared(model, device)).offers).toEqual([]);
    info.cacheInvalid = false;
    file.dirty = true;
    expect((await listShared(model, device)).offers).toEqual([]);
    file.dirty = false;
    draft = file.id;
    expect((await listShared(model, device)).offers).toEqual([]);
});
test('listShared rejects invalid names after removing the KDBX extension', async () => {
    const { model, file, device } = await sharedFixture();
    for (const name of ['.kdbx', '   ', 'private/work.kdbx', 'a'.repeat(121)]) {
        file.name = name;
        expect((await listShared(model, device)).offers).toEqual([]);
    }
});
test('WebDAV, linked files, demos, read-only and inactive vaults never enter P2P', () => {
    for (const props of [{ storage: 'webdav' }, { storage: 'local-file' }, { storage: 'other' },
        { demo: true }, { readOnly: true }, { active: false }, { chalResp: true }]) {
        const { model, file } = modelFixture();
        expect(eligible(model, file)).toBe(true);
        Object.assign(file, props);
        expect(eligible(model, file)).toBe(false);
    }
});
test('unsaved work blocks only the relevant vault, including stale cache, pending saves and drafts', () => {
    for (const flag of ['modified', 'syncing', 'syncError', 'created', 'dirty']) {
        const { model, file } = modelFixture();
        Object.assign(file, { [flag]: true });
        expect(clean(model, file)).toBe(false);
    }
    const { model, file, info } = modelFixture();
    draft = 'work';
    expect(clean(model, file)).toBe(true);
    draft = file.id;
    expect(clean(model, file)).toBe(false);
    draft = '';
    info.cacheInvalid = true;
    expect(clean(model, file)).toBe(false);
});
for (const change of ['lock', 'reopen', 'edit', 'draft', 'link', 'replace', 'policy']) {
    test(change + ' before commit preserves original KDBX and never publishes a replacement', async () => {
        const { file, host, local, remote, model, settings } = await hostFixture();
        const db = file.db;
        beforeCommit = () => {
            if (change === 'lock') access.state = 'securing';
            if (change === 'reopen') access.epoch++;
            if (change === 'edit') file.editSeq++;
            if (change === 'draft') draft = file.id;
            if (change === 'link') file.storage = 'webdav';
            if (change === 'replace') model.files[0] = modelFixture().file;
            if (change === 'policy') settings.canSaveTo = false;
        };
        await expect(host.install(local, remote)).rejects.toThrow('vault changed');
        expect(file.db === db).toBe(true);
        expect(await hash(disk)).toBe(local.head);
        expect(file.reload).not.toHaveBeenCalled();
        expect(record.peers[0].confirmed).toBeUndefined();
    });
}
test('stale storage, a paused device or a revoked grant blocks installation', async () => {
    const { host, local, remote, file } = await hostFixture();
    disk = remote;
    await expect(host.install(local, remote)).rejects.toThrow('stale disk');
    disk = local.bytes;
    record.peers[0].paused = true;
    await expect(host.install(local, remote)).rejects.toThrow('pair changed');
    record.peers.length = 0;
    await expect(host.install(local, remote)).rejects.toThrow('pair changed');
    expect(file.reload).not.toHaveBeenCalled();
});
test('wrong vault root, wrong credentials and corrupt KDBX never replace the original', async () => {
    const { host, local, credentials, file } = await hostFixture();
    const other = Kdbx.create(credentials, 'Personal');
    await expect(host.install(local, await other.save())).rejects.toThrow('vault mismatch');
    other.credentials = new Credentials(ProtectedValue.fromString('different'));
    await expect(host.install(local, await other.save())).rejects.toThrow();
    await expect(host.install(local, new ArrayBuffer(1))).rejects.toThrow();
    expect(await hash(disk)).toBe(local.head);
    expect(file.reload).not.toHaveBeenCalled();
});
test('saving and confirming are separate events and the new encrypted file can be reopened', async () => {
    const { host, local, remote, file, credentials } = await hostFixture();
    const result = await host.install(local, remote);
    expect(file.reload).toHaveBeenCalledTimes(1);
    expect(record.peers[0].head).toBeUndefined();
    const saved = await Kdbx.load(disk.slice(0), credentials);
    expect(saved.getDefaultGroup().entries[0].fields.get('Title')).toBe('Phone edit');
    await host.confirm(result);
    expect(record.peers[0].head).toBe(await hash(disk));
    expect(record.peers[0].confirmed).toBeGreaterThan(0);
});
test('unrelated histories stay encrypted and staged, even if one device claims a baseline', async () => {
    const { host, file, local, remote } = await hostFixture();
    record.peers[0].base = local.bytes;
    local.base = local.head;
    expect(await host.reconcile(local, remote, false)).toBeUndefined();
    expect(await hash(record.peers[0].pending!)).toBe(await hash(remote));
    await expect(reviewPlan(file, record.peers[0], local)).rejects.toThrow('missing baseline');
    expect(await hash(disk)).toBe(local.head);
    expect(file.reload).not.toHaveBeenCalled();
});

test('old first-sync reviews distinguish an equivalent re-save from an independent change', async () => {
    const { host, local, remote, file } = await hostFixture();
    expect(await host.equivalent!(local, await file.db.save())).toBe(true);
    expect(await host.equivalent!(local, remote)).toBe(false);
});

test('keeping this device requires a current review and backs up the other encrypted branch', async () => {
    const { host, file, model, local, remote } = await hostFixture();
    await host.stage(local, remote, false);
    const reviewer = vaultHost(model, file, structuredClone(record.peers[0]), () => {}, true);
    await expect(reviewer.keepLocal(nonce())).rejects.toThrow();
    await expect(host.keepLocal(local.head)).rejects.toThrow();
    record.peers[0].confirmed = 1;
    await expect(reviewer.keepLocal(local.head)).rejects.toThrow();
    delete record.peers[0].confirmed;
    await reviewer.keepLocal(local.head);
    const foreign = await hash(remote);
    expect(await hash(record.previous!)).toBe(foreign);
    expect(record.peers[0].resolved).toEqual({ head: local.head, replaces: foreign });
    expect(record.peers[0].pending).toBeUndefined();
    expect(await hash(disk)).toBe(local.head);
    await expect(reviewer.keepLocal(local.head)).rejects.toThrow();
});
