import { expect, mock, test } from 'bun:test';
import type { AppModel } from '../../vault/src/models/app-model';
import type { FileModel } from '../../vault/src/models/file-model';

const work = { id: 'work' } as FileModel;
const travel = { id: 'travel' } as FileModel;
const app = {} as AppModel;
const pauseVault = mock(async (_file: FileModel) => {});
const state = mock(async (id: string) => {
    if (id === 'unavailable') throw Error('storage');
    return { peers: id === work.id ? [{ paused: true }, {}] : [{ paused: true }] };
});

mock.module('../src/extensions/device-sync/runtime', () => ({ runtime: () => ({ pauseVault }) }));
mock.module('../src/extensions/device-sync/store', () => ({ state, hasSyncRecord: async () => true }));
mock.module('../src/i18n', () => ({ t: (key: string) => key }));
mock.module('../src/vault-location', () => ({ vaultDisplayName: () => '' }));
const { checkLocalFileChange } = await import('../src/vault-sync-method');

test('one selected device prevents linking, including during a global pause', async () => {
    pauseVault.mockClear();
    await expect(checkLocalFileChange(app, work, true, () => true)).rejects.toThrow('Stop P2P');
    await checkLocalFileChange(app, travel, true, () => true);
    expect(pauseVault).not.toHaveBeenCalled();
});

test('unlinking a legacy mixed vault pauses its grants before it returns to browser storage', async () => {
    pauseVault.mockClear();
    await checkLocalFileChange(app, work, false, () => true);
    await checkLocalFileChange(app, travel, false, () => true);
    expect(pauseVault.mock.calls).toEqual([[work]]);
});

test('a stale request cannot change grants and unreadable state never authorizes a new link', async () => {
    pauseVault.mockClear();
    await checkLocalFileChange(app, work, false, () => false);
    const unavailable = { id: 'unavailable' } as FileModel;
    await expect(checkLocalFileChange(app, unavailable, true, () => true)).rejects.toThrow('storage');
    expect(pauseVault).not.toHaveBeenCalled();
});
