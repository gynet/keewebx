import { beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { offerId } from '../../vault/src/comp/device-sync/catalog';
import type { AppModel } from '../../vault/src/models/app-model';
import type { FileModel } from '../../vault/src/models/file-model';
import type { VaultState } from '../src/extensions/core/device-sync/store';

const db = { getDefaultGroup: () => ({ uuid: { id: 'test' } }) };
const work = { db, id: 'work', active: true } as FileModel;
const travel = { db, id: 'travel', active: true } as FileModel;
const app = { files: new Map([[work.id, work], [travel.id, travel]]) } as unknown as AppModel;
const phone = { key: 'phone', secret: 'secret', name: 'Phone' };
const records = new Map<string, VaultState>();
async function state(id: string) {
    const record = records.get(id);
    if (!record) throw Error('storage');
    return structuredClone(record);
}

mock.module('storage', () => ({ Storage: {} }));
mock.module('../src/extensions/core/device-sync/trystero', () => ({ trystero: {} }));
mock.module('../src/extensions/core/device-sync/services', () => ({ readPreferences: () => ({ enabled: false }) }));
mock.module('../src/extensions/core/device-sync/store', () => ({
    state, hasSyncRecord: async () => true, pendingRemovals: mock(), clearRemoval: mock(), removalId: mock(), inbox: mock(), withdraw: mock(), grantSecret: mock(), hasGrant: mock(), stopGrant: mock(),
    saved: mock(), addDevice: mock(), removeDevice: mock(), devices: mock(), deviceIdentity: mock(),
    async update(id: string, edit: (record: VaultState) => void) {
        const record = await state(id);
        edit(record);
        records.set(id, record);
    }
}));
mock.module('../src/i18n', () => ({ t: (key: string) => key }));
mock.module('../src/vault-location', () => ({ vaultDisplayName: () => '' }));
const { runtime } = await import('../src/extensions/core/device-sync/runtime');
const { checkLocalFileChange } = await import('../src/extensions/core/device-sync/vault-sync-method');
const pauseVault = spyOn(runtime(app), 'pauseVault');

beforeEach(() => {
    pauseVault.mockClear();
    const paused = { key: 'tablet', secret: 'tablet-secret', name: 'Tablet', paused: true };
    records.set(work.id, { peers: [paused, phone] });
    records.set(travel.id, { peers: [paused], copyGrants: [] });
});

test('one selected device prevents linking, including during a global pause', async () => {
    await expect(checkLocalFileChange(app, work, true, () => true)).rejects.toThrow('Stop P2P');
    await checkLocalFileChange(app, travel, true, () => true);
    expect(pauseVault).not.toHaveBeenCalled();
});

test('linking a vault with only copy grants clears sharing before returning', async () => {
    const grant = { key: phone.key, id: await offerId(phone, 'travel-root') };
    records.set(travel.id, { peers: [], copyGrants: [grant] });
    await checkLocalFileChange(app, travel, true, () => false);
    expect((await state(travel.id)).copyGrants).toEqual([grant]);
    expect(pauseVault).not.toHaveBeenCalled();

    await checkLocalFileChange(app, travel, true, () => true);
    expect(pauseVault.mock.calls).toEqual([[travel]]);
    expect((await state(travel.id)).copyGrants).toBeUndefined();
});

test('unlinking a legacy mixed vault pauses its grants before it returns to browser storage', async () => {
    await checkLocalFileChange(app, work, false, () => true);
    await checkLocalFileChange(app, travel, false, () => true);
    expect(pauseVault.mock.calls).toEqual([[work]]);
});

test('a stale request cannot change grants and unreadable state never authorizes a new link', async () => {
    await checkLocalFileChange(app, work, false, () => false);
    const unavailable = { id: 'unavailable' } as FileModel;
    await expect(checkLocalFileChange(app, unavailable, true, () => true)).rejects.toThrow('storage');
    expect(pauseVault).not.toHaveBeenCalled();
});
