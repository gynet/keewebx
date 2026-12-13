import { expect, mock, test } from 'bun:test';
import { nonce } from '../../vault/src/comp/device-sync/identity';
import type { Removal, VaultState } from '../src/extensions/core/device-sync/store';

mock.module('storage', () => ({ Storage: {} }));
const { queueRemovals, removalId, inbox, stopGrant } = await import('../src/extensions/core/device-sync/store');

function notices(record?: VaultState) {
    const writes: { value: Removal; id: string[] }[] = [];
    const request = { result: record, onsuccess() {} };
    const store = {
        get(key: string[]) {
            expect(key).toEqual(['device-sync', 'local-id']);
            return request;
        },
        put(value: Removal, id: string[]) { writes.push({ value, id }); }
    };
    queueRemovals(store as unknown as IDBObjectStore, 'local-id');
    request.onsuccess();
    return writes;
}

test('only sync grants produce notices, never copy permissions or peers already removed', () => {
    expect(notices()).toEqual([]);
    const peer = { key: nonce(), name: 'Laptop', scope: nonce(), secret: nonce() };
    expect(notices({ peers: [], copyGrants: [{ key: peer.key, id: nonce() }] })).toEqual([]);
    expect(notices({ peers: [{ ...peer, removed: true, paused: true }] })).toEqual([]);
    expect(notices({ peers: [{ ...peer, scope: undefined }] })).toEqual([]);
});

test('removal is scoped to the vault and peer, without retaining snapshots, names or grant secrets', () => {
    const scope = nonce(), bytes = new ArrayBuffer(512);
    const peer = { key: nonce(), name: 'Laptop', secret: nonce(), scope, base: bytes, pending: bytes };
    const other = { ...peer, key: nonce(), paused: true, name: 'Phone' };
    const records = { peers: [peer, other], previous: bytes };
    const [first, second] = notices(records);
    expect(first.id).toEqual(removalId(peer.key, scope));
    expect(second.id).toEqual(removalId(other.key, scope));
    expect(first.id).not.toEqual(removalId(peer.key, nonce()));
    expect(Object.keys(first.value).sort()).toEqual(['expires', 'key', 'scope', 'token']);
    expect(first.value.expires).toBeGreaterThan(Date.now());
    expect(first.value.token).not.toBe(second.value.token);
    expect(first.value.token).not.toBe(notices(records)[0].value.token);
    expect(JSON.stringify(first)).not.toContain(peer.secret);
});

test('the return address is directional and rotates with the pairing', async () => {
    const a = { key: nonce(), name: 'A', secret: nonce() };
    const b = { ...a, key: nonce(), name: 'B' };
    const address = await inbox(a, b.key);
    expect(address).toBe(await inbox(b, b.key));
    expect(address).not.toBe(await inbox(b, a.key));
    expect(address).not.toBe(await inbox({ ...a, secret: nonce() }, b.key));
});

test('unchecking notifies only that peer once and keeps the merge baseline', () => {
    const peer = { key: nonce(), secret: nonce(), name: 'Phone', base: new ArrayBuffer(8), paused: false };
    const scope = nonce();
    const writes: string[][] = [];
    const store = { put(_: Removal, id: string[]) { writes.push(id); } } as unknown as IDBObjectStore;
    stopGrant(store, peer, scope);
    stopGrant(store, peer, scope);
    expect(writes).toEqual([removalId(peer.key, scope)]);
    expect(peer.paused).toBe(true);
    expect(peer.base.byteLength).toBe(8);
});
