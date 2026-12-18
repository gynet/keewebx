import { expect, mock, test } from 'bun:test';
import { linkedFileStorage } from '@keewebx/linked-local-file/contract';
import type { AppModel } from '../src/models/app-model';
import type { FileModel } from '../src/models/file-model';
import { IoBrowserCache } from '../src/storage/io-browser-cache';
import { Logger } from '../src/util/logger';

mock.module('../src/models/app-settings-model', () => ({ AppSettingsModel: {} }));
mock.module('../src/models/runtime-data-model', () => ({ RuntimeDataModel: {} }));
const { StorageCache } = await import('../src/storage/impl/storage-cache');
const cache = new StorageCache();
mock.module('../src/storage', () => ({ Storage: { cache } }));
const { saveLocalFile } = await import('../src/hooks/local-save');

// No extension is registered. Keep both cache adapters and the transaction
// completion handler real, controlling only the database open and IDB events.
function pendingSave() {
    const model = {} as AppModel;
    const file = { id: 'work', db: {}, path: '', storage: null } as FileModel;
    const bytes = Uint8Array.of(0, 2, 255).buffer;
    const done = mock((_error?: unknown) => {});
    const put = mock();
    const clear = mock();
    const tx = { objectStore: () => ({ put, delete: clear }) } as unknown as IDBTransaction;
    const transaction = mock(() => tx);
    const io = new IoBrowserCache({ cacheName: 'files', logger: new Logger('test', undefined, Logger.Level.Off) });
    cache.io = io;
    let open!: () => void;
    io.initDb = callback => {
        open = () => {
            io.db = { transaction } as unknown as IDBDatabase;
            callback?.();
        };
    };
    let active = true;
    saveLocalFile(model, file, file.id, bytes, () => active, done);
    expect(done).not.toHaveBeenCalled();
    return { file, bytes, done, open, transaction, tx, put, clear, cancel() { active = false; } };
}

const changes: [string, (pending: ReturnType<typeof pendingSave>) => void][] = [
    ['cancelling the save', pending => pending.cancel()],
    ['changing the file ID', ({ file }) => { file.id = 'other'; }],
    ['replacing the open database', ({ file }) => { file.db = {} as FileModel['db']; }],
    ['changing the path', ({ file }) => { file.path = 'other'; }],
    ['linking a local file', ({ file }) => { file.storage = linkedFileStorage; }]
];

for (const [change, invalidate] of changes) {
    test(change + ' before the cache opens fails an unobserved save without a write', () => {
        const pending = pendingSave();
        invalidate(pending);
        pending.open();
        expect(pending.transaction).not.toHaveBeenCalled();
        expect(pending.clear).not.toHaveBeenCalled();
        expect(pending.done).toHaveBeenCalledTimes(1);
        expect(pending.done.mock.calls[0][0]).toEqual(Error('Local save expired'));
    });
}

test('an unobserved local save reports success only after the cache commits', () => {
    const { open, bytes, put, clear, tx, done } = pendingSave();
    open();
    expect(clear).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledWith(['removed-copy', 'work']);
    expect(put).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledWith(bytes, 'work');
    expect(done).not.toHaveBeenCalled();
    tx.oncomplete?.(new Event('complete'));
    expect(done).toHaveBeenCalledTimes(1);
    expect(done.mock.calls[0][0]).toBeUndefined();
});

test('a transaction abort after the put still fails an unobserved local save', () => {
    const { open, put, clear, tx, done } = pendingSave();
    open();
    expect(clear).toHaveBeenCalledWith(['removed-copy', 'work']);
    expect(put).toHaveBeenCalledTimes(1);
    expect(done).not.toHaveBeenCalled();
    tx.onabort?.(new Event('abort'));
    expect(done).toHaveBeenCalledTimes(1);
    expect(done.mock.calls[0][0]).toMatchObject({ name: 'AbortError' });
});
