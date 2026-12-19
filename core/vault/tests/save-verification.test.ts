import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import EventEmitter from 'node:events';
import { ByteUtils, Credentials, CryptoEngine, Int64, Kdbx, ProtectedValue, VarDictionary } from 'kdbxweb';
import { argon2d, argon2id } from 'hash-wasm';
import { saveAndLock } from '../src/comp/app/vault-lifecycle';
import { getSessionAccess } from '../src/comp/app/session-access';
import { fileSyncState, SyncScheduler } from '../src/comp/app/sync-scheduler';
import { loadVaultData, pendingFormatFixes } from '../src/util/kdbxweb/compatibility';
import { captureSaveCredentials, releaseSaveCredentials } from '../src/util/kdbxweb/save-verification';

// Real AppModel, FileModel, serialization and verification. Only platform I/O and
// unrelated collection/view dependencies are replaced. Run in a separate Bun process.
const events = new EventEmitter();
class QuietLogger { info() {} debug() {} error() {} warn() {} }
const cache = { save: mock((_id: unknown, _opts: unknown, _data: ArrayBuffer, done: (error?: unknown) => void) => done()) };
const remote = { name: 'webdav', enabled: true, load: mock(() => {}),
    save: mock((_path: unknown, _opts: unknown, _data: ArrayBuffer, done: (error?: unknown, stat?: object) => void) => done(undefined, { rev: 'saved' })),
    stat: undefined as undefined | ((path: unknown, opts: unknown, done: (error?: unknown, stat?: object) => void) => void) };
mock.module('framework/events', () => ({ Events: events }));
mock.module('storage', () => ({ Storage: { cache, webdav: remote } }));
mock.module('demo.kdbx', () => ({ default: '' }));
mock.module('collections/group-collection', () => ({ GroupCollection: class extends Array {} }));
mock.module('collections/file-collection', () => ({ FileCollection: class extends Array {} }));
mock.module('collections/file-info-collection', () => ({ FileInfoCollection: { get() {}, save() {} } }));
mock.module('models/file-info-model', () => ({ FileInfoModel: class {} }));
mock.module('util/formatting/icon-url-format', () => ({ IconUrlFormat: {} }));
mock.module('hooks/storage-guards', () => ({ runBeforeOpen() {}, runBeforeSync() {} }));
mock.module('collections/search-result-collection', () => ({ SearchResultCollection: class {} }));
mock.module('const/runtime-info', () => ({ RuntimeInfo: { beta: false } }));
mock.module('const/timeouts', () => ({ Timeouts: {} }));
mock.module('models/app-settings-model', () => ({ AppSettingsModel: {} }));
mock.module('models/entry-model', () => ({ EntryModel: class {} }));
mock.module('models/group-model', () => ({ GroupModel: class {} }));
mock.module('models/menu/menu-model', () => ({ MenuModel: class {} }));
mock.module('util/features', () => ({ Features: {} }));
mock.module('comp/i18n/date-format', () => ({ DateFormat: {} }));
mock.module('util/formatting/url-format', () => ({ UrlFormat: {} }));
mock.module('util/locale', () => ({ Locale: { openFileNoCacheError: 'No cache' } }));
mock.module('util/logger', () => ({ Logger: QuietLogger }));
mock.module('util/fn', () => ({ noop: () => {}, debounce: (fn: unknown) => fn }));


const { AppModel } = await import('../src/models/app-model');
const { FileModel } = await import('../src/models/file-model');
const { saveVault, exportVault } = await import('../src/comp/app/vault-files');
const load = Kdbx.load;
const password = 'Disposable verification password';
const pw = () => ProtectedValue.fromString(password);
function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void, reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
beforeEach(() => {
    events.removeAllListeners(); cache.save.mockClear(); remote.save.mockClear(); remote.load.mockClear(); remote.stat = undefined;
    CryptoEngine.setArgon2Impl(async (password, salt, memory, iterations, length, parallelism, type) =>
        ByteUtils.arrayToBuffer(await (type === CryptoEngine.Argon2TypeArgon2d ? argon2d : argon2id)({
            password: new Uint8Array(password), salt: new Uint8Array(salt), memorySize: memory,
            iterations, parallelism, hashLength: length, outputType: 'binary'
        })));
});
afterEach(() => { mock.restore(); Kdbx.load = load; });
function indexed<T extends { id: string }>(items: T[]) {
    return Object.assign(items, { get: (id: string) => items.find(item => item.id === id) });
}
async function setup(storage: string | null = null, offlineDisabled = false) {
    const db = Kdbx.create(new Credentials(pw()), 'Verification'); await db.credentials.ready;
    db.header.kdfParameters!.set('M', VarDictionary.ValueType.UInt64, Int64.from(32 * 1024));
    db.header.kdfParameters!.set('I', VarDictionary.ValueType.UInt64, Int64.from(2));
    const entry = db.createEntry(db.getDefaultGroup()); entry.fields.set('Title', 'Recoverable change');
    const file = new FileModel({ id: 'verification', active: true, name: 'Verification', storage, path: '/verification.kdbx' });
    file.db = db; file.groups = [] as any; file.setModified(); Object.defineProperty(file, 'reload', { value: mock(() => {}) });
    const files = indexed([file]);
    const info = { id: file.id, name: file.name, storage, modified: false, set(props: object) { Object.assign(this, props); } };
    const infos = Object.assign(indexed([info]), { save: mock(() => {}) });
    const app = Object.create(AppModel.prototype) as InstanceType<typeof AppModel>;
    Object.assign(app, { files, fileInfos: infos, settings: { saveVerify: true, disableOfflineStorage: offlineDisabled, rememberKeyFiles: 'none' },
        getFileInfo: () => info, getStoreOpts: async () => ({}), scheduleBackupFile: mock(() => {}), refresh: mock(() => {}),
        closeAllFiles: mock(() => { file.active = false; files.length = 0; }) });
    const done = mock((_error?: unknown) => {});
    return { app, file, db, entry, info, infos, done };
}
function holdVerification(fail = false) {
    const started = deferred(), release = deferred();
    const spy = spyOn(Kdbx, 'load').mockImplementation(async (data, credentials, options) => {
        const reopened = await load(data, credentials, options);
        started.resolve(); await release.promise;
        if (fail) throw new Error('Controlled verification failure');
        return reopened;
    });
    return { started, release, spy };
}

for (const tag of ['EnableSearching', 'UsageCount']) {
    test(`explicit save repairs empty ${tag} without edits and only clears the warning on success`, async () => {
        const h = await setup();
        const nested = h.db.createGroup(h.db.getDefaultGroup(), 'Nested');
        const child = h.db.createEntry(nested);
        child.fields.set('Password', ProtectedValue.fromString('synthetic protected value'));
        child.pushHistory();
        const build = h.db.buildXml.bind(h.db);
        h.db.buildXml = ctx => {
            build(ctx);
            const fields = h.db.xml!.getElementsByTagName(tag);
            fields[fields.length - 1].textContent = '';
        };
        const open = (data: ArrayBuffer | string) => loadVaultData(data, new Credentials(pw()));
        const legacy = await open(await h.db.save());
        expect(legacy.xml).toBeUndefined();
        expect(pendingFormatFixes(legacy)).toEqual([tag]);
        const imported = await open(await h.db.saveXml());
        expect(imported.xml).toBeUndefined();
        expect(pendingFormatFixes(imported)).toEqual([tag]);
        h.file.db = legacy;
        h.file.set({ dirty: false, modified: false, created: false });
        h.app.settings.saveVerify = false;
        await new Promise(resolve => h.app.syncFile(h.file, undefined, resolve));
        expect(cache.save).not.toHaveBeenCalled();
        expect(pendingFormatFixes(await open(await exportVault(h.file)))).toBeUndefined();
        expect(pendingFormatFixes(legacy)).toEqual([tag]);
        const spy = spyOn(Kdbx, 'load');
        cache.save.mockImplementationOnce((_id, _opts, _data, done) => done(new Error('Cache write failed')));
        await expect(saveVault(h.app, h.file)).rejects.toThrow();
        expect(spy).toHaveBeenCalledTimes(1);
        expect(pendingFormatFixes(legacy)).toEqual([tag]);
        await saveVault(h.app, h.file);
        expect(spy).toHaveBeenCalledTimes(2);
        expect(pendingFormatFixes(legacy)).toBeUndefined();
        const repaired = await open(cache.save.mock.calls.at(-1)![2]);
        expect(pendingFormatFixes(repaired)).toBeUndefined();
        const group = repaired.getGroup(nested.uuid)!;
        expect(group.enableSearching).toBeNull();
        expect(group.entries[0].history[0].times.usageCount).toBe(0);
        expect((group.entries[0].fields.get('Password') as ProtectedValue).getText()).toBe('synthetic protected value');
    });
}

for (const [tag, value] of [
    ['EnableSearching', ''], ['EnableAutoType', ''], ['UsageCount', ''], ['IconID', '  '],
    ['MasterKeyChangeRec', '1.5'], ['MasterKeyChangeForce', 'NaN'], ['MaintenanceHistoryDays', '1e2'],
    ['UsageCount', '-1'], ['DataTransferObfuscation', '2'], ['HistoryMaxItems', '-2'],
    ['HistoryMaxItems', '2147483648'], ['HistoryMaxSize', '-2147483649'], ['DataTransferObfuscation', '']
]) {
    test(`verification rejects an encrypted vault with an invalid ${tag} before publishing it`, async () => {
        const h = await setup('webdav');
        const group = h.db.createGroup(h.db.getDefaultGroup(), 'Nested');
        h.db.createEntry(group).pushHistory();
        const buildXml = h.db.buildXml.bind(h.db);
        h.db.buildXml = ctx => {
            buildXml(ctx);
            const fields = h.db.xml!.getElementsByTagName(tag);
            fields[fields.length - 1].textContent = value;
        };
        const error = await new Promise(resolve => h.app.syncFile(h.file, undefined, resolve));
        expect(error).toMatchObject({ code: 'SaveVerificationFailed' });
        expect(cache.save).not.toHaveBeenCalled();
        expect(remote.save).not.toHaveBeenCalled();
        expect(h.file.dirty).toBe(true);
    });
}

for (const mode of ['local', 'remote-cache', 'remote-no-cache', 'stat-error'] as const) {
    for (const timing of ['immediate', 'delayed'] as const) test(`${mode}: ${timing} verification failure cannot publish bytes or report success`, async () => {
        const h = await setup(mode === 'local' ? null : 'webdav', mode === 'remote-no-cache');
        if (mode === 'stat-error') remote.stat = (_path, _opts, done) => done(new Error('offline'));
        const warning = mock(); events.on('save-verify-failed', warning);
        const gate = holdVerification(true);
        h.app.syncFile(h.file, undefined, h.done);
        await gate.started.promise;
        if (timing === 'delayed') { await settle(); await settle(); }
        // Cache/remote callbacks are synchronous: the old implementation had already
        // completed them and cleared dirty by this point, before verification settled.
        expect(cache.save).not.toHaveBeenCalled(); expect(remote.save).not.toHaveBeenCalled();
        expect(h.done).not.toHaveBeenCalled(); expect(h.file.syncing).toBe(true);
        gate.release.resolve(); await settle();
        expect(h.done).toHaveBeenCalledTimes(1);
        expect(h.done.mock.calls[0][0]).toMatchObject({ code: 'SaveVerificationFailed' });
        expect(h.file.dirty).toBe(true); expect(h.file.modified).toBe(true); expect(h.file.active).toBe(true);
        expect(fileSyncState(h.file)).toBe('error');
        expect(warning).toHaveBeenCalledTimes(1);
        expect(cache.save).not.toHaveBeenCalled(); expect(remote.save).not.toHaveBeenCalled();
        expect(h.app.scheduleBackupFile).not.toHaveBeenCalled();
        // Recovery does not depend on the failed serialized bytes.
        gate.spy.mockRestore();
        const recovered = await load(await h.db.save(), new Credentials(pw()));
        expect(recovered.getDefaultGroup().entries[0].fields.get('Title')).toBe('Recoverable change');
    });
}

async function watchSaves(storage: string | null = null) {
    const { file } = await setup(storage);
    file.set({ dirty: false, modified: false, created: false });
    const sync = mock(() => {});
    const scheduler = new SyncScheduler(sync, () => true, () => {}, { debounce: 0, retry: [0] });
    scheduler.watch(file);
    return { file, sync };
}

test('publishing a saved peer snapshot does not start another browser save', async () => {
    const { file, sync } = await watchSaves();
    // Applying an incoming snapshot advances the edit sequence after storage
    // has already committed and read back the same bytes.
    file.set({ editSeq: file.editSeq + 1, syncDate: new Date() });
    await settle();
    expect(sync).not.toHaveBeenCalled();
    file.setModified();
    await settle();
    expect(sync).toHaveBeenCalledTimes(1);
});

for (const storage of [null, 'webdav']) {
    test(`a save completed before the debounce expires retains only remote checks (${storage ?? 'browser'})`, async () => {
        const { file, sync } = await watchSaves(storage);
        file.setModified();
        file.set({ dirty: false, modified: false });
        await settle();
        expect(sync).toHaveBeenCalledTimes(storage ? 1 : 0);
    });
}

test('a clean cached WebDAV vault reports a failed remote check until the server confirms it', async () => {
    const { file } = await setup('webdav');
    const scheduler = new SyncScheduler(() => {}, () => false, () => {});
    scheduler.watch(file);
    file.set({ modified: false, dirty: false });
    for (const reason of ['HTTP status 403', 'Network error']) {
        file.set({ syncRemoteError: true, syncError: reason });
        expect(fileSyncState(file)).toBe('error');
        expect(scheduler.summary()).toMatchObject({ state: 'error', files: [{ state: 'error', error: reason }] });
    }
    file.set({ syncing: true });
    expect(fileSyncState(file)).toBe('syncing');
    file.set({ syncing: false, syncRemoteError: false, syncError: null });
    expect(scheduler.summary()).toMatchObject({ state: 'saved', files: [{ state: 'saved', error: null }] });
    file.set({ modified: true, syncRemoteError: true, syncError: 'Network error' });
    expect(fileSyncState(file)).toBe('offline');
});

test('successful verification runs once before cache and remote callbacks; downloaded bytes reopen', async () => {
    const h = await setup('webdav'), gate = holdVerification();
    h.app.syncFile(h.file, undefined, h.done); await gate.started.promise;
    expect(cache.save).not.toHaveBeenCalled(); expect(remote.save).not.toHaveBeenCalled();
    gate.release.resolve(); await settle();
    expect(gate.spy).toHaveBeenCalledTimes(1); expect(h.done).toHaveBeenCalledTimes(1);
    expect(h.done.mock.calls[0][0]).toBeUndefined(); expect(h.file.dirty).toBe(false);
    expect(cache.save).toHaveBeenCalledTimes(1); expect(remote.save).toHaveBeenCalledTimes(1);
    const data = remote.save.mock.calls[0][2];
    const reopened = await load(data, new Credentials(pw()));
    expect(reopened.getDefaultGroup().entries[0].fields.get('Title')).toBe('Recoverable change');
});

test('verification warning clears only after the verified bytes are saved successfully', async () => {
    const h = await setup(), gate = holdVerification();
    const passed = mock(); events.on('save-verify-passed', passed);
    let finish!: (error?: unknown) => void;
    cache.save.mockImplementationOnce((_id, _opts, _data, done) => { finish = done; });
    h.app.syncFile(h.file, undefined, h.done); await gate.started.promise;
    gate.release.resolve(); await settle();
    expect(cache.save).toHaveBeenCalledTimes(1); expect(passed).not.toHaveBeenCalled();
    finish(new Error('Cache write failed')); await settle();
    expect(h.file.dirty).toBe(true); expect(passed).not.toHaveBeenCalled();
    h.app.syncFile(h.file, undefined, h.done);
    for (let i = 0; i < 100 && h.done.mock.calls.length < 2; i++) await settle();
    expect(h.file.dirty).toBe(false); expect(passed).toHaveBeenCalledTimes(1);
});

test('edits during verification remain dirty after the verified snapshot is saved', async () => {
    const h = await setup(), gate = holdVerification();
    const passed = mock(); events.on('save-verify-passed', passed);
    h.app.syncFile(h.file, undefined, h.done); await gate.started.promise;
    h.entry.fields.set('Title', 'Newer unsaved edit'); h.file.setModified();
    gate.release.resolve(); await settle();
    expect(h.done).toHaveBeenCalledTimes(1); expect(h.done.mock.calls[0][0]).toBeUndefined();
    expect(h.file.dirty).toBe(true); expect(h.file.modified).toBe(true);
    expect(passed).not.toHaveBeenCalled();
    const reopened = await load(cache.save.mock.calls[0][2], new Credentials(pw()));
    expect(reopened.getDefaultGroup().entries[0].fields.get('Title')).toBe('Recoverable change');
    expect(h.entry.fields.get('Title')).toBe('Newer unsaved edit');
});

test('lock waits for verification failure and keeps recoverable live data open; retry can close', async () => {
    const h = await setup(), gate = holdVerification(true);
    getSessionAccess(h.app).beginSecuring();
    const locking = saveAndLock(h.app); const failed = locking.catch((error: Error) => error);
    await settle(); expect(h.file.syncing).toBe(true); expect(h.file.syncError).toBeNull();
    await gate.started.promise; await settle();
    expect(h.app.closeAllFiles).not.toHaveBeenCalled(); expect(cache.save).not.toHaveBeenCalled();
    gate.release.resolve(); expect((await failed as Error).message).toContain('Changes could not be saved');
    expect(h.app.closeAllFiles).not.toHaveBeenCalled(); expect(h.file.dirty).toBe(true);
    gate.spy.mockRestore(); await saveAndLock(h.app);
    expect(h.app.closeAllFiles).toHaveBeenCalledTimes(1);
});

test('timeout/recovery during verification rejects late publication and closure', async () => {
    const h = await setup(), gate = holdVerification(); const access = getSessionAccess(h.app);
    const epoch = access.beginSecuring(), controller = new AbortController();
    const locking = saveAndLock(h.app, controller.signal); const canceled = locking.catch((error: Error) => error);
    await gate.started.promise; controller.abort(); access.requireRecovery(epoch); expect((await canceled as Error).message).toContain('canceled');
    gate.release.resolve(); await settle();
    expect(cache.save).not.toHaveBeenCalled(); expect(h.app.closeAllFiles).not.toHaveBeenCalled();
    expect(h.file.dirty).toBe(true); expect(h.file.syncError).toContain('expired');
});

test('stalled verification times out without publication; late completion cannot change its result', async () => {
    const h = await setup(), gate = holdVerification();
    const setTimer = globalThis.setTimeout;
    let expire!: () => void;
    spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, delay?: number) => {
        if (delay === 30_000) expire = fn;
        return setTimer(fn, delay);
    }) as typeof setTimeout);
    const failed = mock(), passed = mock();
    events.on('save-verify-failed', failed); events.on('save-verify-passed', passed);
    h.app.syncFile(h.file, undefined, h.done); await gate.started.promise;
    expire(); await settle();
    expect(h.done).toHaveBeenCalledTimes(1);
    expect(h.done.mock.calls[0][0]).toMatchObject({ code: 'SaveVerificationFailed' });
    expect(h.file.syncing).toBe(false); expect(h.file.dirty).toBe(true);
    expect(cache.save).not.toHaveBeenCalled(); expect(failed).toHaveBeenCalledTimes(1);
    gate.release.resolve(); await settle();
    expect(h.done).toHaveBeenCalledTimes(1); expect(passed).not.toHaveBeenCalled();
    expect(cache.save).not.toHaveBeenCalled(); expect(h.file.dirty).toBe(true);
    const credentials = gate.spy.mock.calls[0][1];
    expect(credentials.passwordHash!.value.every((byte) => byte === 0)).toBe(true);
});

test('Classic opt-out retains its callback behavior without verification', async () => {
    const h = await setup(); h.app.settings.saveVerify = false;
    const spy = spyOn(Kdbx, 'load'); h.app.syncFile(h.file, undefined, h.done);
    for (let i = 0; i < 100 && !h.done.mock.calls.length; i++) await settle();
    expect(spy).not.toHaveBeenCalled(); expect(h.done).toHaveBeenCalledTimes(1);
    expect(h.done.mock.calls[0][0]).toBeUndefined(); expect(h.file.dirty).toBe(false);
});

test('detached credential factors survive live mutation; temporary buffers do not alias originals', async () => {
    const h = await setup(); const original = h.db.credentials.passwordHash!;
    const snapshot = captureSaveCredentials(h.db.credentials);
    expect(snapshot.passwordHash).not.toBe(original);
    expect(snapshot.passwordHash!.getText()).toBe(original.getText());
    releaseSaveCredentials(snapshot);
    expect(snapshot.passwordHash!.value.every((byte) => byte === 0)).toBe(true);
    expect(original.value.some((byte) => byte !== 0)).toBe(true);
});

for (const factors of ['password-key', 'key-only', 'challenge'] as const) {
    test(`verified saves preserve ${factors} credentials and Classic callbacks`, async () => {
        const h = await setup();
        const key = new Uint8Array(32).fill(19);
        const challenge = mock((bytes: ArrayBuffer) => CryptoEngine.sha256(bytes));
        const credentials = () => new Credentials(factors === 'key-only' ? null : pw(),
            factors === 'challenge' ? null : key.slice(), factors === 'challenge' ? challenge : undefined);
        h.db.credentials = credentials(); await h.db.credentials.ready;
        const passwordHash = h.db.credentials.passwordHash, keyHash = h.db.credentials.keyFileHash;
        h.app.syncFile(h.file, undefined, h.done);
        for (let i = 0; i < 100 && !h.done.mock.calls.length; i++) await settle();
        expect(h.done).toHaveBeenCalledTimes(1); expect(h.done.mock.calls[0][0]).toBeUndefined();
        expect(h.file.dirty).toBe(false);
        expect(h.db.credentials.passwordHash).toBe(passwordHash); expect(h.db.credentials.keyFileHash).toBe(keyHash);
        const reopened = await load(cache.save.mock.calls[0][2], credentials());
        expect(reopened.getDefaultGroup().entries[0].fields.get('Title')).toBe('Recoverable change');
        if (factors === 'challenge') expect(challenge).toHaveBeenCalledTimes(3);
    });
}

test('credential changes during verification cannot publish stale bytes or saved state', async () => {
    const h = await setup(), gate = holdVerification();
    h.app.syncFile(h.file, undefined, h.done); await gate.started.promise;
    h.file.setPassword(ProtectedValue.fromString('Replacement password'));
    gate.release.resolve(); await settle();
    expect(h.done).toHaveBeenCalledTimes(1);
    expect(h.done.mock.calls[0][0]).toBeInstanceOf(Error);
    expect((h.done.mock.calls[0][0] as Error).message).toContain('database changed');
    expect(cache.save).not.toHaveBeenCalled(); expect(h.file.dirty).toBe(true);
});

test('database replacement during verification cannot publish or become the replacement reset baseline', async () => {
    const h = await setup(), gate = holdVerification();
    h.app.syncFile(h.file, undefined, h.done); await gate.started.promise;
    const replacement = Kdbx.create(new Credentials(ProtectedValue.fromString('Replacement')), 'Replacement');
    await replacement.credentials.ready; h.file.db = replacement;
    const baseline = h.file.oldPasswordHash;
    gate.release.resolve(); await settle();
    expect(h.done.mock.calls[0][0]).toContain('database changed');
    expect(h.file.db).toBe(replacement); expect(h.file.oldPasswordHash).toBe(baseline);
    expect(cache.save).not.toHaveBeenCalled(); expect(h.file.dirty).toBe(true);
});

test('optional continuation guard denies late verification publication without changing Classic defaults', async () => {
    const h = await setup('webdav'), gate = holdVerification(); let allowed = true;
    h.app.syncFile(h.file, { canContinue: () => allowed }, h.done); await gate.started.promise;
    allowed = false; gate.release.resolve(); await settle();
    expect(h.done.mock.calls[0][0]).toContain('expired');
    expect(cache.save).not.toHaveBeenCalled(); expect(remote.save).not.toHaveBeenCalled();
    expect(h.file.dirty).toBe(true);
});

for (const boundary of ['cancel', 'database', 'credentials', 'wrong-key-after-cancel'] as const) {
    test(`remote merge ${boundary} during decrypt cannot adopt credentials or mutate the live database`, async () => {
        const h = await setup('webdav');
        const bytes = await h.db.save(), before = h.entry.fields.get('Title');
        const entered = deferred(), release = deferred(); let allowed = true;
        spyOn(Kdbx, 'load').mockImplementation(async (data, credentials, options) => {
            const db = await load(data, credentials, options);
            db.getDefaultGroup().entries[0].fields.set('Title', 'Must not publish');
            entered.resolve(); await release.promise;
            if (boundary === 'wrong-key-after-cancel') throw Object.assign(new Error('Invalid key'), { code: 'InvalidKey' });
            return db;
        });
        h.file.mergeOrUpdate(bytes, null, h.done, () => allowed);
        await entered.promise;
        if (boundary === 'database') h.file.db = Kdbx.create(new Credentials(pw()), 'Replacement');
        else if (boundary === 'credentials') h.file.db.credentials = new Credentials(pw());
        else allowed = false;
        const currentDb = h.file.db, currentCredentials = h.file.db.credentials;
        release.resolve(); await settle();
        expect(h.done).toHaveBeenCalledTimes(1);
        expect(h.done.mock.calls[0][0]).toBeInstanceOf(Error);
        expect((h.done.mock.calls[0][0] as { code?: string }).code).not.toBe('InvalidKey');
        expect(h.file.db).toBe(currentDb); expect(h.file.db.credentials).toBe(currentCredentials);
        expect(h.entry.fields.get('Title')).toBe(before); expect(h.file.reload).not.toHaveBeenCalled();
    });
}

test('Classic remote merge without a guard retains successful adoption', async () => {
    const h = await setup('webdav'); const bytes = await h.db.save(); h.file.modified = false;
    h.file.mergeOrUpdate(bytes, null, h.done);
    for (let i = 0; i < 100 && !h.done.mock.calls.length; i++) await settle();
    expect(h.done).toHaveBeenCalledTimes(1); expect(h.done.mock.calls[0][0]).toBeUndefined();
    expect(h.file.db).not.toBe(h.db); expect(h.file.reload).toHaveBeenCalledTimes(1);
});
