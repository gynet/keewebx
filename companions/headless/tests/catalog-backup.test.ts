import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateIdentity, identity, nonce, type Identity } from '@keewebx/crypto';
import type { Pair } from '@keewebx/p2p/pairing';
import { ownerTag } from '@keewebx/sync/catalog';
import { signRevision } from '@keewebx/sync/revision';
import { initStore, openStore, storeReceipt, storeStatus, type HeadlessStore } from '../src';
import { saveCatalogCopy } from '../src/catalog-backup';
import { kdbx } from './volume-kdbx.mjs';

const device = () => generateIdentity().then(identity);
const current = () => {};
const offer = { id: nonce(), name: 'Shared' };
let root: string, directory: string, vaultId: string;
let store: HeadlessStore, local: Identity, sender: Identity, peer: Pair;

beforeEach(async () => {
    root = mkdtempSync(join(realpathSync(tmpdir()), 'catalog-backup-'));
    directory = join(root, 'store');
    initStore(directory);
    store = openStore(directory);
    local = await device();
    sender = await device();
    peer = { key: sender.publicKey, secret: nonce() };
    vaultId = await ownerTag(peer, offer.id);
});

afterEach(() => {
    store.close();
    rmSync(root, { recursive: true });
});

test('reopening on a renamed offer preserves the original KDBX bytes and the local receipt', async () => {
    const first = await kdbx.save('First');
    const second = await kdbx.save('Second', first.slice(0));
    const input = first.slice(0);
    const saving = saveCatalogCopy(store, local, peer, offer, input, current);
    new Uint8Array(input).fill(0);
    expect(await saving).toBe('saved');
    const [base] = await store.list(vaultId);
    expect(base.deviceId).toBe(local.publicKey);
    expect(base.parents).toEqual([]);
    const receipt = await storeReceipt(directory, vaultId, base.revisionId);
    store.close();
    store = openStore(directory);
    expect(await saveCatalogCopy(store, local, peer, { ...offer, name: 'Renamed' }, first, current)).toBe('unchanged');
    expect(await storeReceipt(directory, vaultId, base.revisionId)).toEqual(receipt);
    expect(await saveCatalogCopy(store, local, peer, offer, second, current)).toBe('saved');
    const history = await store.list(vaultId);
    expect(history).toHaveLength(2);
    const tip = history.find(row => row.revisionId !== base.revisionId)!;
    expect(tip.parents).toEqual([base.revisionId]);
    expect((await store.read(vaultId, base.revisionId))?.bytes).toEqual(first);
    expect((await store.read(vaultId, tip.revisionId))?.bytes).toEqual(second);
});

test('identically named offers stay separate by peer and offer ID', async () => {
    const bytes = await kdbx.save('First');
    const other = { key: (await device()).publicKey, secret: nonce() };
    await saveCatalogCopy(store, local, peer, offer, bytes, current);
    await saveCatalogCopy(store, local, other, offer, bytes, current);
    await saveCatalogCopy(store, local, peer, { ...offer, id: nonce() }, bytes, current);
    expect(storeStatus(directory)).toMatchObject({ vaults: 3, revisions: 3 });
});

for (const reason of ['ambiguous', 'incomplete', 'access-denied']) {
    test('refuses an unsafe local history before duplicate detection · ' + reason, async () => {
        const bytes = await kdbx.save('Existing');
        async function add(author: Identity, timestamp: number, parents: string[]) {
            const revision = await signRevision(author, { vaultId, timestamp, parents }, bytes);
            await store.putIfAbsent({ revision, bytes }, current);
            return revision.revisionId;
        }
        const base = await add(reason === 'access-denied' ? sender : local, 1, []);
        await add(local, 2, [base]);
        if (reason === 'ambiguous') await add(local, 3, [base]);
        if (reason === 'incomplete') await add(local, 3, [nonce()]);
        const before = await store.list(vaultId);
        await expect(saveCatalogCopy(store, local, peer, offer, bytes, current)).rejects.toThrow(reason);
        expect(await store.list(vaultId)).toEqual(before);
    });
}

test('a revoked catalog session rolls back at the SQLite commit boundary', async () => {
    const bytes = await kdbx.save('Revoked');
    let active = true;
    const interrupted: HeadlessStore = {
        ...store,
        putIfAbsent(value, guard) {
            return store.putIfAbsent(value, () => {
                active = false;
                guard();
            });
        }
    };
    await expect(saveCatalogCopy(interrupted, local, peer, offer, bytes, () => {
        if (!active) throw Error('cancelled');
    })).rejects.toThrow('access-denied');
    expect(await store.list(vaultId)).toEqual([]);
});

test('a missing readback cannot be reported as a successful save', async () => {
    const bytes = await kdbx.save('Missing');
    const missing = { ...store, async read() { return undefined; } };
    await expect(saveCatalogCopy(missing, local, peer, offer, bytes, current)).rejects.toThrow('integrity');
});
