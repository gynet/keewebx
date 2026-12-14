import { expect, mock, test } from 'bun:test';
import { offerId, ownerTag } from '../../vault/src/comp/device-sync/catalog';
import { hash, nonce } from '../../vault/src/comp/device-sync/identity';
import type { Peer, VaultState } from '../src/extensions/core/device-sync/store';
import { progressFor } from '../src/extensions/core/device-sync/progress';

mock.module('storage', () => ({ Storage: {} }));
const { enablePeer, seedBase, sourceDevice } = await import('../src/extensions/core/device-sync/enrollment');
const phone = { name: 'Phone', key: nonce(), secret: nonce() };

test('opening a shared copy verifies its decrypted root, sender and current pairing secret', async () => {
    const root = nonce(), id = await offerId(phone, root);
    const source = { owner: await ownerTag(phone, id), id };
    expect(await sourceDevice(source, root, [{ ...phone, key: nonce() }, phone])).toBe(phone);
    await expect(sourceDevice(source, nonce(), [phone])).rejects.toThrow();
    await expect(sourceDevice(source, root, [{ ...phone, secret: nonce() }])).rejects.toThrow();
    await expect(sourceDevice(source, root, [])).rejects.toThrow();
    await expect(sourceDevice({ ...source, owner: nonce() }, root, [phone])).rejects.toThrow();
});

test('enrollment clears only the matching stop notice and never forges a receipt', async () => {
    const remove = mock();
    const store = { delete: remove } as unknown as IDBObjectStore;
    const record: VaultState = { peers: [] };
    const grant = { ...phone, scope: nonce() };
    const peer: Peer = enablePeer(record, store, grant);
    expect(remove.mock.calls[0][0].slice(-2)).toEqual([phone.key, grant.scope]);
    const bytes = new Uint8Array([1]).buffer, head = await hash(bytes);
    seedBase(peer, bytes, head);
    const progress = progressFor([{ ...peer, pending: false }], head, () => 'confirmed');
    expect(progress.synced).toBe(0);
    expect(progress.confirmed).toHaveLength(0);
    seedBase(peer, new ArrayBuffer(2), nonce());
    expect(peer.base).toBe(bytes);
    expect(peer.head).toBe(head);
    peer.paused = true;
    expect(() => seedBase(peer, bytes, head)).toThrow();
    expect(() => enablePeer(record, store, { ...grant, secret: nonce() })).toThrow();
    expect(peer.paused).toBe(true);
    enablePeer(record, store, { ...grant });
    expect(peer.awaitingConsent).toBe(true);
    expect(record.peers).toHaveLength(1);
});
