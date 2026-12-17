import { expect, mock, test } from 'bun:test';
import { offerId, ownerTag } from '@keewebx/sync/catalog';
import { hash, nonce } from '@keewebx/crypto';
import type { Peer, VaultState } from '../store';
import { progressFor } from '../progress';

mock.module('storage', () => ({ Storage: {} }));
const { enablePeer, seedBase, sourceDevice } = await import('../enrollment');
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

test('each active grant keeps one local generation across reloads and rotates on re-enrollment', () => {
    const grant = { ...phone, scope: nonce() };
    const store = { delete: mock() } as unknown as IDBObjectStore;
    const record: VaultState = { peers: [] };
    const original: Peer = enablePeer(record, store, grant);
    const id = original.grantId;
    expect(id).toMatch(/^[a-f0-9]{64}$/);
    const restored = structuredClone(record);
    const same: Peer = enablePeer(restored, store, grant);
    expect(same.grantId).toBe(id);
    same.paused = true;
    const resumed: Peer = enablePeer(restored, store, grant);
    expect(resumed.grantId).toMatch(/^[a-f0-9]{64}$/);
    expect(resumed.grantId).not.toBe(id);
    expect(original.grantId).toBe(id);
    expect(grant).not.toHaveProperty('grantId');
});
