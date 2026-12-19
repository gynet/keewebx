import { test, expect, mock, beforeEach } from 'bun:test';
import { EventEmitter } from 'node:events';
import { CryptoEngine, Kdbx, Credentials, ProtectedValue } from 'kdbxweb';
import { argon2 } from '../../../core/db/test/test-support/argon2';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { VaultState } from '../store';
import { offerId } from '@keewebx/sync/catalog';
import { nonce, hash } from '@keewebx/crypto';

CryptoEngine.setArgon2Impl(argon2);
const browser = { isSecureContext: true, RTCPeerConnection: class {}, top: {} };
browser.top = browser;
const preferences = new Map<string, string>();
Object.assign(globalThis, {
    window: browser,
    localStorage: { getItem: (key: string) => preferences.get(key) ?? null,
        setItem: (key: string, value: string) => { preferences.set(key, value); } }
});
const session = new EventEmitter();
const access = {
    state: 'open', epoch: 1,
    isCurrent(epoch: number) { return this.epoch === epoch; },
    subscribeInvalidation(listener: () => void) {
        session.on('invalidate', listener);
        return () => session.off('invalidate', listener);
    }
};
let draft = '', disk: ArrayBuffer, record: VaultState;
let beforeCommit: () => void, afterCommit: () => void;
const cache = { enabled: true };
mock.module('storage', () => ({ Storage: { cache } }));
mock.module('comp/app/session-access', () => ({ getSessionAccess: () => access }));
mock.module('app/pending-drafts', () => ({ blocksVaultReplacement: (file: string) => draft === file }));
mock.module('../store', () => ({
    devices: mock(),
    grantSecret: mock(), removalId: mock(),
    deviceIdentity: mock(),
    state: async () => structuredClone(record),
    saved: async () => disk.slice(0),
    async openConflictCopies(_id: string, _vaultId: string, guard: () => void) {
        type Copies = Awaited<ReturnType<typeof import('../store').openConflictCopies>>;
        const stage: Copies['stage'] = async (local, incoming, edit) => {
            guard();
            if (await hash(disk) !== local.head) throw Error('stale disk');
            const staged = structuredClone(record);
            edit(staged, structuredClone(incoming));
            beforeCommit();
            guard();
            record = staged;
            afterCommit();
        };
        return { stage };
    },
    async update(_id: string, edit: (value: VaultState) => void, expected: ArrayBuffer, next?: ArrayBuffer, guard?: () => void) {
        const staged = structuredClone(record);
        if (await hash(disk) !== await hash(expected)) throw Error('stale disk');
        edit(staged);
        beforeCommit();
        guard?.();
        record = staged;
        if (next) {
            record.previous = expected.slice(0);
            disk = next.slice(0);
        }
        afterCommit();
    }
}));
const { rememberManagementVaults } = await import('../management');
const { allowed, canManageDevices, canPairDevice, clean, eligible, vaultHost, reviewPlan, readSharedCopy, recoveryGuard }:
    typeof import('../host') = require('../host');
const { listShared }: typeof import('../discovery') = require('../discovery');

function modelFixture() {
    const file = { id: 'personal', active: true, editSeq: 7, set(update: object) { Object.assign(this, update); },
        reload: mock(() => {}), setOpenFile() {}, getLocalEditState() {} } as unknown as FileModel;
    const info = { id: file.id, cacheInvalid: false, set() {} };
    const settings = { canSaveTo: true, canOpen: true, canOpenSettings: true, canOpenStorage: true, disableOfflineStorage: false };
    const files = [file];
    Object.assign(files, {
        get: (id: string) => files.find(f => f.id === id),
        hasOpenFiles: () => files.some(f => f.active)
    });
    const fileInfos = Object.assign([info], {
        get(id: string) { return fileInfos.find(item => item.id === id); }, save() {}
    });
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
    let granted = true;
    const current = () => { if (!granted) throw Error('revoked'); };
    const host = vaultHost(f.model, f.file, pair, current);
    const local = await host.read();
    db.getDefaultGroup().entries[0].fields.set('Title', 'Phone edit');
    const remote = await db.save();
    return { ...f, host, local, remote, credentials, pair, current, revoke: () => { granted = false; } };
}
beforeEach(() => {
    preferences.clear();
    browser.isSecureContext = cache.enabled = true;
    browser.top = browser;
    access.epoch = 1;
    access.state = 'open';
    beforeCommit = () => {};
    afterCommit = () => {};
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
    const { model, files, file, info, fileInfos } = modelFixture();
    files.length = fileInfos.length = 0;
    expect(canManageDevices(model)).toBe(true);
    fileInfos.push(info);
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
test('unrelated imports cannot expose previous pairings, including after a reload', () => {
    const { model, files, file, fileInfos, info } = modelFixture();
    file.db = Kdbx.create(new Credentials(null), 'Original');
    rememberManagementVaults(model, true);
    files.length = 0;
    const replacement = { ...file, db: Kdbx.create(new Credentials(null), 'Original') } as FileModel;
    files.push(replacement);
    expect(canManageDevices(model)).toBe(false);
    rememberManagementVaults(model, true);
    files.length = 0;
    const other = { ...replacement, id: 'other' } as FileModel;
    files.push(other);
    fileInfos.push({ ...info, id: other.id });
    expect(canPairDevice(model)).toBe(true);
    expect(canManageDevices(model)).toBe(false);
    rememberManagementVaults(model, true);
    const reloaded = { ...model } as AppModel;
    expect(canManageDevices(reloaded)).toBe(false);
    files.push(file);
    expect(canManageDevices(reloaded)).toBe(true);
    rememberManagementVaults(reloaded, true);
    files.pop();
    expect(canManageDevices(reloaded)).toBe(true);
    files.length = fileInfos.length = 0;
    rememberManagementVaults(reloaded, true);
    expect(canManageDevices(reloaded)).toBe(true);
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
    const { model, host, file, local, remote, current } = await hostFixture();
    record.peers[0].base = local.bytes;
    local.base = local.head;
    expect(await host.reconcile(local, remote, false)).toBeUndefined();
    expect(await hash(record.peers[0].pending!)).toBe(await hash(remote));
    await expect(reviewPlan(model, file, record.peers[0], local, current)).rejects.toThrow('missing baseline');
    expect(await hash(disk)).toBe(local.head);
    expect(file.reload).not.toHaveBeenCalled();
});

test('old first-sync reviews distinguish an equivalent re-save from an independent change', async () => {
    const { host, local, remote, file } = await hostFixture();
    expect(await host.equivalent!(local, await file.db.save())).toBe(true);
    expect(await host.equivalent!(local, remote)).toBe(false);
});

test('keeping this device requires a current review and backs up the other encrypted branch', async () => {
    const { host, file, model, local, remote, current } = await hostFixture();
    await host.stage(local, remote, false);
    const reviewer = vaultHost(model, file, structuredClone(record.peers[0]), current, true);
    expect(await reviewer.reviewFirstSync()).toBe(local.head);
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

test('revoking the grant inside a transaction blocks the file, staged branch and receipt', async () => {
    const { model, file, pair, remote } = await hostFixture();
    for (const action of ['install', 'stage', 'confirm'] as const) {
        let revoked = false;
        const host = vaultHost(model, file, pair, () => { if (revoked) throw Error('revoked'); });
        const local = await host.read();
        beforeCommit = () => { revoked = true; };
        await expect(host[action](local, remote, false)).rejects.toThrow('revoked');
        expect(record.peers[0].pending).toBeUndefined();
        expect(record.peers[0].confirmed).toBeUndefined();
        expect(await hash(disk)).toBe(local.head);
        expect(file.reload).not.toHaveBeenCalled();
    }
});

test('a stale head or mutated caller buffers cannot replace the pinned revision', async () => {
    const { host, local, remote } = await hostFixture();
    const forged = { ...local, head: nonce() };
    await expect(host.install(forged, remote)).rejects.toThrow('stale revision');
    await expect(host.confirm(forged)).rejects.toThrow('stale revision');
    const head = await hash(remote);
    const installing = host.install(local, remote);
    new Uint8Array(local.bytes).fill(0);
    new Uint8Array(remote).fill(0);
    const result = await installing;
    expect(await hash(record.previous!)).toBe(local.head);
    expect(await hash(disk)).toBe(head);
    await expect(host.confirm(local)).rejects.toThrow('stale revision');
    new Uint8Array(result.bytes).fill(0);
    await host.confirm(result);
    expect(await hash(record.peers[0].base!)).toBe(head);
});

test('failed readback or a session change after storage commit never publishes to the editor', async () => {
    for (const failure of ['readback', 'vault changed']) {
        const { file, host, local, remote } = await hostFixture();
        const original = file.db;
        afterCommit = () => {
            if (failure === 'readback') disk = local.bytes;
            else access.epoch++;
        };
        await expect(host.install(local, remote)).rejects.toThrow(failure);
        expect(file.db === original).toBe(true);
        expect(file.reload).not.toHaveBeenCalled();
        expect(record.peers[0].confirmed).toBeUndefined();
        expect(await hash(record.previous!)).toBe(local.head);
    }
});

async function fork(conflict: boolean) {
    const { file, model, pair, local: base, remote, credentials, current } = await hostFixture();
    record.peers[0].base = base.bytes;
    record.peers[0].head = base.head;
    const entry = file.db.getDefaultGroup().entries[0];
    entry.fields.set(conflict ? 'Title' : 'Notes', 'Local edit');
    disk = await file.db.save();
    const host = vaultHost(model, file, pair, current);
    const local = await host.read();
    return { file, model, host, local, remote, credentials, current };
}

test('automatic merge returns only a verified encrypted snapshot and preserves both edits', async () => {
    const { host, local, remote, credentials } = await fork(false);
    const result = await host.reconcile(local, remote, true);
    expect(Object.keys(result!).sort()).toEqual(['base', 'bytes', 'head']);
    expect(result!.head).toBe(await hash(disk));
    const reopened = await Kdbx.load(disk.slice(0), credentials);
    const fields = reopened.getDefaultGroup().entries[0].fields;
    expect(fields.get('Title')).toBe('Phone edit');
    expect(fields.get('Notes')).toBe('Local edit');
});

test('only the current local review can resolve a staged field conflict', async () => {
    const { file, model, host, local, remote } = await fork(true);
    expect(await host.reconcile(local, remote, true)).toBeUndefined();
    const peer = structuredClone(record.peers[0]);
    let enabled = true;
    const guard = () => { if (!enabled) throw Error('disabled'); };
    const preview = await reviewPlan(model, file, peer, local, guard);
    expect(preview.conflicts.map(field => field.field)).toEqual(['Title']);
    enabled = false;
    expect(() => preview.conflicts).toThrow('disabled');
    enabled = true;
    const stale = await reviewPlan(model, file, peer, local, guard, ['local']);
    access.epoch++;
    await expect(stale.apply()).rejects.toThrow('vault changed');
    const revoked = await reviewPlan(model, file, peer, local, guard, ['remote']);
    record.peers[0].removed = true;
    await expect(revoked.apply()).rejects.toThrow('pair changed');
    delete record.peers[0].removed;
    const reviewer = vaultHost(model, file, peer, guard, true);
    const current = await reviewer.read();
    const plan = await reviewPlan(model, file, peer, current, guard, ['remote']);
    const merged = await plan.apply();
    expect(await hash(disk)).toBe(local.head);
    await reviewer.install(current, merged);
    expect(record.peers[0].resolved?.replaces).toBe(await hash(remote));
    expect(file.db.getDefaultGroup().entries[0].fields.get('Title')).toBe('Phone edit');
});

test('losing the common base invalidates a prepared resolution of the same two heads', async () => {
    const { file, model, host, local, remote, current } = await fork(true);
    await host.reconcile(local, remote, true);
    const peer = structuredClone(record.peers[0]);
    const reviewer = vaultHost(model, file, peer, current, true);
    const seen = await reviewer.read();
    const plan = await reviewPlan(model, file, peer, seen, current, ['remote']);
    const merged = await plan.apply();
    delete record.peers[0].conflictBase;
    await expect(reviewer.install(seen, merged)).rejects.toThrow();
    expect(await hash(disk)).toBe(local.head);
    expect(record.peers[0].pendingHead).toBe(await hash(remote));
});

test('conflict downloads respect session, file, credential and export policy changes', async () => {
    const { file, model, settings, current, credentials } = await hostFixture();
    const valid = recoveryGuard(model, file, current);
    file.dirty = true;
    valid(); // Downloading an older copy never installs it over a draft.
    settings.canSaveTo = false;
    expect(valid).toThrow('vault changed');
    settings.canSaveTo = true;
    const beforeLock = recoveryGuard(model, file, current);
    access.epoch++;
    expect(beforeLock).toThrow('vault changed');
    const beforeReplacement = recoveryGuard(model, file, current);
    file.db = await Kdbx.load(disk.slice(0), credentials);
    expect(beforeReplacement).toThrow('vault changed');
    const beforePassword = recoveryGuard(model, file, current);
    await credentials.setPassword(ProtectedValue.fromString('changed'));
    expect(beforePassword).toThrow('vault changed');
});

test('a reused file ID cannot disclose the encrypted bytes of another root', async () => {
    const { file, model, pair, credentials, current } = await hostFixture();
    const copy = await readSharedCopy(model, file, current);
    expect(copy.bytes).toEqual(disk);
    disk = await Kdbx.create(credentials, 'Other').save();
    await expect(readSharedCopy(model, file, current)).rejects.toThrow('vault mismatch');
    await expect(vaultHost(model, file, pair, current).read()).rejects.toThrow('vault mismatch');
});

test('a new pending branch survives a stale receipt or install even when disk is unchanged', async () => {
    const { host, local, remote } = await hostFixture();
    record.peers[0].pending = remote;
    record.peers[0].pendingHead = await hash(remote);
    await expect(host.confirm(local)).rejects.toThrow('stale branch');
    await expect(host.install(local, remote)).rejects.toThrow('stale branch');
    expect(record.peers[0].pendingHead).toBe(await hash(remote));
    expect(await hash(disk)).toBe(local.head);
});

test('save notifications carry no model and end on unsubscribe, lock or revocation', async () => {
    const { file, host, revoke } = await hostFixture();
    const events = new EventEmitter();
    file.on = events.on.bind(events);
    file.off = events.off.bind(events);
    const saved = mock(() => {});
    const finish = () => events.emit('change:syncing', file, false);
    const off = host.onVaultSaved(saved);
    finish();
    file.syncError = 'failed';
    await Promise.resolve();
    expect(saved).not.toHaveBeenCalled();
    file.syncError = null;
    file.editSeq++;
    finish();
    await Promise.resolve();
    expect(saved.mock.calls).toEqual([[]]);
    finish();
    off();
    await Promise.resolve();
    host.onVaultSaved(saved);
    finish();
    session.emit('invalidate');
    await Promise.resolve();
    host.onVaultSaved(saved);
    finish();
    revoke();
    await Promise.resolve();
    expect(saved).toHaveBeenCalledTimes(1);
    expect(events.listenerCount('change:syncing')).toBe(0);
    expect(session.listenerCount('invalidate')).toBe(0);
});

test('re-enrollment with the same pairing and branch invalidates old reads, installs and receipts', async () => {
    const { host, local, remote, file, model, current } = await hostFixture();
    const renewed = { ...record.peers[0], grantId: nonce() };
    record.peers = [renewed];
    await expect(host.read()).rejects.toThrow('pair changed');
    await expect(host.install(local, remote)).rejects.toThrow('pair changed');
    await expect(host.confirm(local)).rejects.toThrow('pair changed');
    expect(await hash(disk)).toBe(local.head);
    expect(file.reload).not.toHaveBeenCalled();
    expect(renewed.confirmed).toBeUndefined();
    const active = vaultHost(model, file, renewed, current);
    const latest = await active.read();
    await active.confirm(latest);
    expect(record.peers[0].head).toBe(local.head);
});

test('replaying an incorporated branch preserves the exact saved version without another write', async () => {
    const { file, model, host, local, remote, current } = await fork(false);
    const merged = await host.reconcile(local, remote, true);
    if (!merged) throw Error('expected a merge');
    const previous = record.previous!.slice(0);
    const writes = mock(() => {});
    beforeCommit = writes;
    for (const incoming of [remote, local.bytes, remote]) {
        const resumed = vaultHost(model, file, record.peers[0], current);
        const saved = await resumed.read();
        const result = await resumed.reconcile(saved, incoming, true);
        expect(result?.head).toBe(merged.head);
        expect(disk).toEqual(merged.bytes);
        expect(record.previous).toEqual(previous);
    }
    expect(writes).not.toHaveBeenCalled();
});

test('a stale copy can adopt the exact merged version without minting another revision', async () => {
    const { file, model, host, local, remote, current, credentials } = await fork(false);
    const merged = await host.reconcile(local, remote, true);
    if (!merged) throw Error('expected a merge');
    disk = remote.slice(0);
    file.db = await Kdbx.load(disk.slice(0), credentials);
    const resumed = vaultHost(model, file, record.peers[0], current);
    const stale = await resumed.read();
    const result = await resumed.reconcile(stale, merged.bytes, true);
    expect(result?.head).toBe(merged.head);
    expect(disk).toEqual(merged.bytes);
    expect(record.previous).toEqual(remote);
});

test('the same branch with additional history is not a replay', async () => {
    const { file, model, host, local, remote, current, credentials } = await fork(false);
    const merged = await host.reconcile(local, remote, true);
    if (!merged) throw Error('expected a merge');
    const branch = await Kdbx.load(remote.slice(0), credentials);
    const entry = branch.getDefaultGroup().entries[0];
    entry.pushHistory();
    entry.history[0].fields.set('Title', 'Recovered old version');
    const resumed = vaultHost(model, file, record.peers[0], current);
    const saved = await resumed.read();
    const result = await resumed.reconcile(saved, await branch.save(), true);
    if (!result) throw Error('expected a merge with recovered history');
    expect(result.head).not.toBe(merged.head);
    const reopened = await Kdbx.load(disk.slice(0), credentials);
    const history = reopened.getDefaultGroup().entries[0].history;
    expect(history.filter(item => item.fields.get('Title') === 'Recovered old version')).toHaveLength(1);
});

test('a competing change on a replayed clock still opens review', async () => {
    const { file, model, host, local, remote, current, credentials } = await fork(false);
    const merged = await host.reconcile(local, remote, true);
    if (!merged) throw Error('expected a merge');
    const branch = await Kdbx.load(remote.slice(0), credentials);
    branch.getDefaultGroup().entries[0].fields.set('Title', 'Different edit');
    const resumed = vaultHost(model, file, record.peers[0], current);
    const saved = await resumed.read();
    const replacement = await branch.save();
    expect(await resumed.reconcile(saved, replacement, true)).toBeUndefined();
    expect(record.peers[0].pending).toEqual(replacement);
    expect(disk).toEqual(merged.bytes);
});

for (const missing of ['entry', 'custom metadata']) {
    test(`reusing an existing version cannot silently discard ${missing} without a deletion record`, async () => {
        const { file, model, pair, current, credentials } = await hostFixture();
        file.db.meta.customData.set('label', { value: 'Original' });
        disk = await file.db.save();
        const peer = record.peers[0];
        peer.head = await hash(disk);
        peer.base = disk.slice(0);
        const branch = await Kdbx.load(disk.slice(0), credentials);
        if (missing === 'entry') branch.getDefaultGroup().entries.splice(0, 1);
        else branch.meta.customData.delete('label');
        const incoming = await branch.save();
        const host = vaultHost(model, file, pair, current);
        const local = await host.read();
        expect(await host.reconcile(local, incoming, true)).toBeUndefined();
        expect(record.peers[0].pending).toEqual(incoming);
        expect(disk).toEqual(local.bytes);
    });
}

test('three offline copies converge after overlapping merges and replay in either direction', async () => {
    const { local: base, credentials, pair, current } = await hostFixture();
    async function edit(field: string, value: string) {
        const db = await Kdbx.load(base.bytes.slice(0), credentials);
        db.getDefaultGroup().entries[0].fields.set(field, value);
        return db.save();
    }

    // Each restart uses its own saved copy and the last mutually confirmed
    // base. No intermediate confirmation or in-memory merge state survives.
    async function reopenAndMerge(saved: ArrayBuffer, incoming: ArrayBuffer) {
        const { file, model } = modelFixture();
        disk = saved.slice(0);
        file.db = await Kdbx.load(disk.slice(0), credentials);
        record = { peers: [{ ...pair, base: base.bytes.slice(0), head: base.head }] };
        const host = vaultHost(model, file, record.peers[0], current);
        const result = await host.reconcile(await host.read(), incoming, true);
        if (!result) throw Error('unexpected review of independent edits');
        expect(result.bytes).toEqual(disk);
        return result.bytes;
    }

    const a = await edit('Title', 'Desk');
    const b = await edit('Notes', 'Travel');
    const c = await edit('Project', 'Family');
    const ab = await reopenAndMerge(a, b);
    const bc = await reopenAndMerge(b, c);
    const merged = await reopenAndMerge(ab, bc);
    const db = await Kdbx.load(merged.slice(0), credentials);
    const entry = db.getDefaultGroup().entries[0];
    expect(entry.fields.get('Title')).toBe('Desk');
    expect(entry.fields.get('Notes')).toBe('Travel');
    expect(entry.fields.get('Project')).toBe('Family');
    // The common middle edit should appear only once among A, B, C, AB and BC.
    const branches = [a, b, c, ab, bc];
    expect(entry.history).toHaveLength(branches.length);
    const history = entry.history.map(version => version.fields);
    for (const old of branches) {
        const original = await Kdbx.load(old.slice(0), credentials);
        expect(history).toContainEqual(original.getDefaultGroup().entries[0].fields);
        expect(await reopenAndMerge(merged, old)).toEqual(merged);
        expect(record.previous).toBeUndefined();
        expect(await reopenAndMerge(old, merged)).toEqual(merged);
        expect(record.previous).toEqual(old);
    }
}, 15000);

test('four offline Notes edits retain reviewed lines when old branches arrive after reconnect', async () => {
    const { file, credentials, current } = await hostFixture();
    const initial = 'a\nb\nc\nd\ne\nf';
    const desk = 'A\nB1\nc\nD1\ne\nf', phone = 'a\nB2\nC\nD2\ne\nf';
    const tablet = 'a\nb\nc\nd\nE\nf', laptop = 'a\nb\nc\nd\ne\nF';
    const reviewed = 'A\nB1\nC\nD2\ne\nf', withTablet = 'A\nB1\nC\nD2\nE\nf';
    const expected = 'A\nB1\nC\nD2\nE\nF';
    file.db.getDefaultGroup().entries[0].fields.set('Notes', initial);
    const base = await file.db.save(), head = await hash(base);
    record = { peers: ['Phone', 'Tablet', 'Laptop'].map(name =>
        ({ key: nonce(), secret: nonce(), name, head, base: base.slice(0) })) };
    async function edit(notes: string) {
        const branch = await Kdbx.load(base.slice(0), credentials);
        const entry = branch.getDefaultGroup().entries[0];
        entry.pushHistory();
        entry.fields.set('Notes', notes);
        entry.times.lastModTime = new Date(entry.lastModTime + 1000);
        return branch.save();
    }
    // Restart with only the persisted vault and peer records. No peer has
    // acknowledged the new revision yet, so each still shares the first base.
    async function reconnect(index: number, resolving = false) {
        const { model, file } = modelFixture();
        file.db = await Kdbx.load(disk.slice(0), credentials);
        const peer = record.peers[index];
        return { model, file, peer, host: vaultHost(model, file, peer, current, resolving) };
    }

    disk = await edit(desk);
    const incoming = [await edit(phone), await edit(tablet), await edit(laptop)];
    const first = await reconnect(0);
    expect(await first.host.reconcile(await first.host.read(), incoming[0], true)).toBeUndefined();
    const pending = await reconnect(0, true);
    const local = await pending.host.read();
    const plan = await reviewPlan(pending.model, pending.file, pending.peer, local, current, ['local', 'remote']);
    expect(plan.conflicts.map(c => [c.field, c.line])).toEqual([['Notes', 2], ['Notes', 4]]);
    await pending.host.install(local, await plan.apply());
    expect(pending.file.db.getDefaultGroup().entries[0].fields.get('Notes')).toBe(reviewed);

    for (const index of [1, 2]) {
        const { host } = await reconnect(index);
        const merged = await host.reconcile(await host.read(), incoming[index], true);
        expect(merged?.bytes).toEqual(disk);
    }
    const reopened = await Kdbx.load(disk.slice(0), credentials);
    const entry = reopened.getDefaultGroup().entries[0];
    expect(entry.fields.get('Notes')).toBe(expected);
    expect(entry.history.map(v => v.fields.get('Notes')).sort()).toEqual(
        [initial, desk, phone, reviewed, tablet, withTablet, laptop].sort());

    const final = disk.slice(0);
    const writes = mock(() => {});
    beforeCommit = writes;
    for (const index of [2, 1, 0]) {
        const { host } = await reconnect(index);
        const saved = await host.read();
        const replay = await host.reconcile(saved, incoming[index], true);
        expect(replay?.head).toBe(saved.head);
        expect(record.peers[index].pendingHead).toBeUndefined();
        expect(disk).toEqual(final);
    }
    expect(writes).not.toHaveBeenCalled();

    // A different value at the same timestamp still needs a choice.
    const competing = await edit('a\nB3\nC\nD2\ne\nf');
    const { host } = await reconnect(0);
    expect(await host.reconcile(await host.read(), competing, true)).toBeUndefined();
    expect(record.peers[0].pending).toEqual(competing);
    expect(disk).toEqual(final);
}, 15000);
