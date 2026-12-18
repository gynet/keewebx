import { expect, test, type Page } from '@playwright/test';
import { loadStorage } from './revision-fixture';

// Reuse the same vault and revision IDs in separate files and a second local
// database. A broad deletion by vault ID or filename prefix would lose a copy.
const original = 'local-vault';
const copy = original + '-copy';
const other = 'unrelated';
const local = 'removal-local';
const offline = 'removal-offline';

test.beforeEach(async ({ page }) => {
    await loadStorage(page);
    await page.evaluate(async ({ original, copy, other, local, offline }) => {
        const { open, fileRecords, vault, vaultStateKey } = window.revisionTest;
        const revision = '1'.repeat(64);
        const destination = 'editor';
        for (const database of [local, offline]) {
            const cache = await open(database);
            await cache.edit(store => {
                for (const [index, file] of [original, copy, other].entries()) {
                    const scope = file === other ? 'b'.repeat(64) : vault;
                    const records = fileRecords(file, 'revisions', scope);
                    const bytes = Uint8Array.of(database === local ? 1 : 2, 0, index, 255).buffer;
                    const state = { peers: [], storageGrants: [{ key: destination, scope, grantId: '2'.repeat(64) }] };
                    store.put(bytes, file);
                    store.put(state, vaultStateKey(file));
                    store.put(bytes, records.key('payload', revision));
                    store.put({ revisionId: revision }, records.key('metadata', revision));
                    store.put({ revisionId: revision }, records.key('queue', destination, revision));
                    store.put({ revisionId: revision }, records.key('stored', destination, revision));
                    store.put(bytes, fileRecords(file, 'conflicts', scope).key('payload', revision));
                }
            });
            cache.db.close();
        }
    }, { original, copy, other, local, offline });
});

// Inspect persisted bytes and rows through a fresh connection after each action.
function readCopy(page: Page, file: string, database = local) {
    return page.evaluate(async ({ file, database }) => {
        const { open, fileRecords, vaultStateKey } = window.revisionTest;
        const cache = await open(database);
        const range = fileRecords(file).range();
        const [primary, state, keys, values] = await Promise.all([
            cache.values(IDBKeyRange.only(file)), cache.values(IDBKeyRange.only(vaultStateKey(file))),
            cache.keys(range), cache.values(range)
        ]);
        cache.db.close();
        const unpack = (value: unknown) => value instanceof ArrayBuffer ? [...new Uint8Array(value)] : value;
        return {
            primary: primary.map(unpack), state,
            rows: keys.map((key, index) => ({ key, value: unpack(values[index]) }))
        };
    }, { file, database });
}

function otherCopies(page: Page) {
    return Promise.all([
        readCopy(page, copy), readCopy(page, other),
        ...[original, copy, other].map(file => readCopy(page, file, offline))
    ]);
}

test('removing a local file twice leaves independent copies and unrelated queues unchanged after reload', async ({ page }) => {
    const before = await readCopy(page, original);
    expect(before.primary).toEqual([[1, 0, 0, 255]]);
    expect(before.rows).toHaveLength(5);
    const kept = await otherCopies(page);
    await page.evaluate(async ({ original, local }) => {
        const cache = await window.revisionTest.open(local);
        await cache.remove(original);
        await cache.remove(original);
        cache.db.close();
    }, { original, local });
    await page.reload();
    expect(await readCopy(page, original)).toEqual({ primary: [], state: [], rows: [] });
    expect(await otherCopies(page)).toEqual(kept);
});

test('evicting replaceable bytes keeps history, tasks, receipts and conflicts until explicit removal', async ({ page }) => {
    const before = await readCopy(page, original);
    expect(before.primary).toEqual([[1, 0, 0, 255]]);
    expect(before.state).toHaveLength(1);
    expect(before.rows).toHaveLength(5);
    const kept = await otherCopies(page);
    // Repeat eviction after reopening with no primary record left.
    for (const action of ['evict', 'evict', 'remove'] as const) {
        await page.evaluate(async ({ action, original, local }) => {
            const cache = await window.revisionTest.open(local);
            try { await cache[action](original); }
            finally { cache.db.close(); }
        }, { action, original, local });
        await page.reload();
        expect(await readCopy(page, original)).toEqual(action === 'evict' ?
            { ...before, primary: [] } : { primary: [], state: [], rows: [] });
        expect(await otherCopies(page)).toEqual(kept);
    }
});

test('declining cache eviction preserves the primary and every associated record after reopening', async ({ page }) => {
    const before = await readCopy(page, original);
    const kept = await otherCopies(page);
    const checks = await page.evaluate(async ({ original, local }) => {
        const cache = await window.revisionTest.open(local);
        let calls = 0;
        try {
            await cache.evict(original, () => { calls++; return false; });
            return calls;
        } finally { cache.db.close(); }
    }, { original, local });
    expect(checks).toBe(1);
    await page.reload();
    expect(await readCopy(page, original)).toEqual(before);
    expect(await otherCopies(page)).toEqual(kept);
});

function stopLocalQueue(page: Page, abort = false) {
    return page.evaluate(async ({ original, local, abort }) => {
        const { open, revokeUploads, vaultStateKey } = window.revisionTest;
        const cache = await open(local);
        const update = cache.edit(store => {
            const key = vaultStateKey(original);
            const request = store.get(key);
            request.onsuccess = () => {
                const record = request.result;
                revokeUploads(store, original, record);
                const saved = store.put(record, key);
                if (abort) saved.onsuccess = () => store.transaction.abort();
            };
        });
        try {
            await update;
        } finally {
            cache.db.close();
        }
    }, { original, local, abort });
}

test('stopping local queued work preserves the file, its history and its conflict copy', async ({ page }) => {
    const before = await readCopy(page, original);
    const neighbor = await readCopy(page, copy);
    await stopLocalQueue(page);
    await page.reload();
    const kept = before.rows.filter(({ key }) => Array.isArray(key) && !key.includes('queue') && !key.includes('stored'));
    expect(kept).toHaveLength(3);
    expect(await readCopy(page, original)).toEqual({ primary: before.primary, state: [{ peers: [] }], rows: kept });
    expect(await readCopy(page, copy)).toEqual(neighbor);
});

test('an interrupted stop leaves queued work intact for the next session', async ({ page }) => {
    const before = await readCopy(page, original);
    await expect(stopLocalQueue(page, true)).rejects.toThrow('Test write aborted');
    await page.reload();
    expect(await readCopy(page, original)).toEqual(before);
});

test('a late transaction abort restores both primary bytes and associated rows after reopening', async ({ page }) => {
    const before = await readCopy(page, original);
    const neighbor = await readCopy(page, copy);
    const result = await page.evaluate(async ({ original, local }) => {
        const { open, failure } = window.revisionTest;
        const cache = await open(local);
        let removed = false;
        const reason = await failure(cache.remove(original, store => {
            // Queue the inspection from the success handler, behind all
            // deletions scheduled synchronously by IoBrowserCache.remove.
            store.getKey(original).onsuccess = () => {
                const check = store.getKey(original);
                check.onsuccess = () => {
                    removed = check.result === undefined;
                    store.transaction.abort();
                };
            };
        }));
        cache.db.close();
        return { removed, reason };
    }, { original, local });
    expect(result).toEqual({ removed: true, reason: 'AbortError' });
    await page.reload();
    expect(await readCopy(page, original)).toEqual(before);
    expect(await readCopy(page, copy)).toEqual(neighbor);
});
