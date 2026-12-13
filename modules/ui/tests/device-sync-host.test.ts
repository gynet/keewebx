import { test, expect, mock, beforeEach } from 'bun:test';
import { CryptoEngine, Kdbx, Credentials, ProtectedValue } from 'kdbxweb';
import { argon2 } from '../../db/test/test-support/argon2';
import type { AppModel } from '../../vault/src/models/app-model';
import type { FileModel } from '../../vault/src/models/file-model';
import type { VaultState } from '../src/extensions/device-sync/store';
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
mock.module('../src/extensions/device-sync/store', () => ({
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
const { allowed, clean, eligible, vaultHost, reviewPlan } = await import('../src/extensions/device-sync/host');

function modelFixture() {
    const file = { id: 'personal', active: true, editSeq: 7, set(update: object) { Object.assign(this, update); },
        reload: mock(() => {}), setOpenFile() {}, getLocalEditState() {} } as unknown as FileModel;
    const info = { cacheInvalid: false, set() {} };
    const settings = { canSaveTo: true, canOpen: true, canOpenSettings: true, canOpenStorage: true, disableOfflineStorage: false };
    const model = { files: new Map([[file.id, file]]), fileInfos: { get: () => info, save() {} }, settings } as unknown as AppModel;
    return { model, file, info, settings };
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
            if (change === 'replace') (model.files as unknown as Map<string, object>).set(file.id, {});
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
