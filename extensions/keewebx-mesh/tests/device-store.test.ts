import { expect, mock, test } from 'bun:test';
import type { Device } from '../store';
import { deviceNames, memberAlias } from '../member-state';

const peer = { key: 'one', secret: 'original', name: 'Phone' };
const current = () => true;
const io = { initDb: (ready: () => void) => ready(), db: {} };
mock.module('storage', () => ({ Storage: { cache: { io } } }));
const { devices, saveDeviceLabel, saveProposedName } = await import('../store');

// Model the cloned read and the separate commit step of the device-list
// transaction, including the possibility that a successful put rolls back.
function profile(...initial: Device[]) {
    let list = structuredClone(initial);
    let writes = 0;
    let rollback = false;
    io.db = {
        transaction() {
            let update: Device[] | undefined;
            let aborted = false;
            const request = { result: structuredClone(list), onsuccess() {} };
            const tx = {
                oncomplete() {}, onabort() {},
                abort() { aborted = true; this.onabort(); },
                objectStore: () => ({
                    get: () => request,
                    put(next: Device[]) { writes++; update = structuredClone(next); }
                })
            };
            queueMicrotask(() => {
                request.onsuccess();
                if (aborted) return;
                if (rollback && update) { tx.abort(); return; }
                if (update) list = update;
                tx.oncomplete();
            });
            return tx;
        }
    };
    return { writes: () => writes, failCommit: () => { rollback = true; } };
}

test('legacy aliases survive remote renames and clearing reveals the most recent proposal', async () => {
    const other = { ...peer, key: 'two', name: 'Tablet' };
    const db = profile(peer, other);
    expect(await saveProposedName(peer, 'Phone', current)).toBe(true);
    expect(await saveProposedName(peer, '  Work phone  ', current)).toBe(true);
    expect(await saveProposedName(peer, 'Work phone', current)).toBe(false);
    expect(await devices()).toEqual([{ ...peer, alias: 'Phone', proposedName: 'Work phone' }, other]);
    await saveDeviceLabel(peer, { name: '' }, current);
    await saveDeviceLabel(peer, { name: '' }, current);
    expect(await devices()).toEqual([{ ...peer, name: 'Work phone', proposedName: 'Work phone' }, other]);
    expect(db.writes()).toBe(3);
});

test('alias changes use the committed record and can pin the same text as the peer proposal', async () => {
    const paired = { ...peer, ...deviceNames('', 'Phone') };
    const db = profile(paired);
    await saveDeviceLabel(paired, { name: 'Phone' }, current);
    await saveDeviceLabel(paired, { name: '  Phone  ' }, current);
    expect(await saveProposedName(paired, 'Studio', current)).toBe(true);
    const [saved] = await devices();
    expect(saved.name).toBe('Phone');
    expect(memberAlias(saved)).toBe('Phone');
    await saveDeviceLabel(paired, { name: '' }, current);
    expect(await saveProposedName(paired, 'Tablet', current)).toBe(true);
    await saveDeviceLabel(paired, { kind: 'mobile' }, current);
    await saveDeviceLabel(paired, { kind: 'mobile' }, current);
    expect(await devices()).toEqual([{ ...peer, name: 'Tablet', proposedName: 'Tablet', kind: 'mobile' }]);
    expect(db.writes()).toBe(5);
});

test('late proposals, stale callers and invalid names cannot change a pairing', async () => {
    const db = profile(peer);
    expect(await saveProposedName({ ...peer, secret: 'changed' }, 'New name', current)).toBe(false);
    expect(await saveProposedName({ ...peer, key: 'missing' }, 'New name', current)).toBe(false);
    expect(await saveProposedName(peer, 'New name', () => false)).toBe(false);
    await expect(saveProposedName(peer, 'Bad\u202ename', current)).rejects.toThrow();
    await expect(saveDeviceLabel(peer, { name: 'New name' }, () => false)).rejects.toThrow('stale pairing');
    expect(db.writes()).toBe(0);
    expect(await devices()).toEqual([peer]);
});

test('a rolled-back proposal never reports a committed change', async () => {
    const db = profile(peer);
    db.failCommit();
    await expect(saveProposedName(peer, 'New name', current)).rejects.toThrow();
    expect(await devices()).toEqual([peer]);
});
