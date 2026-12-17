import { expect, test } from '@playwright/test';
import * as kdbx from '../../core/db/lib';
import { argon2 } from '../../core/db/test/test-support/argon2';
import { loadStorage } from './revision-fixture';

test.beforeEach(async ({ page }) => loadStorage(page));

test('a new device stages a shared KDBX once while the publisher is offline', async ({ page }) => {
    kdbx.CryptoEngine.setArgon2Impl(argon2);
    const credentials = () => new kdbx.Credentials(kdbx.ProtectedValue.fromString('replica test only'));
    const vault = kdbx.Kdbx.create(credentials(), 'Synthetic vault');
    const entry = vault.createEntry(vault.getDefaultGroup());
    entry.fields.set('Title', 'Independent readback');
    const original = Buffer.from(await vault.save());
    const result = await page.evaluate(async encoded => {
        const { networkGroup, networkReplicas } = window.revisionTest;
        const { cache, network, publish, admin, replica, sources, digest } = await networkGroup();
        const bytes = Uint8Array.from(atob(encoded), ch => ch.charCodeAt(0)).buffer;
        const { share, revision } = await publish(bytes);
        admin.close();
        let requests = 0;
        const pool = networkReplicas(cache.db, network, async () => {
            requests++;
            return { revision, bytes };
        });
        const results = await Promise.all([...sources, ...sources].map(key =>
            pool(share).announce(key, digest, revision)));
        const fileKeys = (await cache.keys()).filter(key => typeof key === 'string');
        network.close();
        cache.db.close();
        const restored = await replica();
        const copy = networkReplicas(restored.cache.db, restored.network, async () => {
            requests++;
            throw Error('unexpected second download');
        })(share);
        const status = await copy.announce(sources[1], digest, revision);
        const saved = await copy.read();
        return { requests, results, fileKeys, status, bytes: Array.from(new Uint8Array(saved!.bytes)) };
    }, original.toString('base64'));
    expect(result.requests).toBe(1);
    expect(result.results).toEqual(Array(6).fill('stored'));
    expect(result.fileKeys).toEqual([]);
    expect(result.status).toBe('present');
    const bytes = Uint8Array.from(result.bytes);
    expect(Buffer.from(bytes).equals(original)).toBe(true);
    const reopened = await kdbx.Kdbx.load(bytes.buffer, credentials());
    const [saved] = reopened.getDefaultGroup().entries;
    expect(saved.uuid.id).toBe(entry.uuid.id);
    expect(saved.fields.get('Title')).toBe('Independent readback');
});

test('source failure retries another member and local removal only clears the selected encrypted copy', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { networkGroup, networkReplicas } = window.revisionTest;
        const { cache, network, publish, replica, sources, digest } = await networkGroup();
        const bytes = Uint8Array.of(1, 2, 3).buffer;
        const a = await publish(bytes), b = await publish(bytes);
        const requests: number[] = [];
        const pool = networkReplicas(cache.db, network, async (key, share) => {
            requests.push(sources.indexOf(key));
            if (key === sources[0]) return undefined;
            const { revision } = share.vaultId === a.share.vaultId ? a : b;
            return { revision, bytes };
        });
        const statuses = await Promise.all(sources.map(key => pool(a.share).announce(key, digest, a.revision)));
        await pool(b.share).announce(sources[2], digest, b.revision);
        await network.setRemoved(a.share, true);
        await network.receive(sources[2], digest, a.share);
        const count = (await cache.keys()).length;
        network.close();
        cache.db.close();
        const restored = await replica();
        const copies = networkReplicas(restored.cache.db, restored.network, async () => undefined);
        const retained = await copies(b.share).read();
        const visible = restored.network.shares.length;
        await restored.network.setRemoved(a.share, false);
        const cleared = await copies(a.share).read();
        return { statuses, requests, count, visible, retained: retained?.revision.revisionId === b.revision.revisionId,
            cleared: cleared === undefined };
    });
    expect(result).toEqual({ statuses: Array(3).fill('stored'), requests: [0, 1, 2],
        count: 2, visible: 1, retained: true, cleared: true });
});

test('another tab stops a share before a delayed response arrives', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { networkGroup, networkReplicas, failure } = window.revisionTest;
        const { cache, network, publish, replica, admin, sources, digest } = await networkGroup();
        const bytes = Uint8Array.of(42).buffer;
        const { share, revision } = await publish(bytes);
        const other = await replica();
        const pool = networkReplicas(cache.db, network, async () => {
            await other.network.receive(sources[1], digest, await admin.stop(share));
            return { revision, bytes };
        });
        const error = await failure(pool(share).announce(sources[0], digest, revision));
        const reopened = await replica();
        await reopened.network.receive(sources[0], digest, share);
        return { error, visible: reopened.network.shares.length, records: (await cache.keys()).length };
    });
    expect(result).toEqual({ error: 'stale network generation', visible: 0, records: 1 });
});
