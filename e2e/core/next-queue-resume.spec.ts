import { expect, test } from '@playwright/test';
import { loadStorage } from './revision-fixture';

test('a running page observes another tab enqueueing work and rechecks after a busy pass', async ({ page, context }) => {
    const writer = await context.newPage();
    await Promise.all([loadStorage(page), loadStorage(writer)]);
    const first = await writer.evaluate(async () => {
        const { open, vault, signer, nonce } = window.revisionTest;
        const cache = await open();
        await cache.save();
        const row = { peer: (await signer()).publicKey, vaultId: vault, grantId: nonce(), revisionId: nonce(), entryId: nonce() };
        await cache.authorizeStorage([row]);
        return row;
    });
    await page.evaluate(async () => {
        const { open, file, vault, observeOutbox, allow } = window.revisionTest;
        const cache = await open();
        const controller = new AbortController();
        window.addEventListener('stop', () => controller.abort(), { once: true });
        let busy = false;
        observeOutbox(cache.db, file, vault, controller.signal, async key => {
            if (busy) document.body.append('overlap');
            busy = true;
            const { queue } = cache.stores();
            const rows = await queue.list(vault, key);
            if (!document.body.textContent) {
                document.body.append('waiting ');
                await new Promise<void>(resolve => window.addEventListener('release', () => resolve(), { once: true }));
            }
            // Model local retirement only. An actual receipt is covered by the two-store recovery test.
            for (const row of rows) await queue.remove(row, allow);
            document.body.append(String(rows.length));
            busy = false;
        });
    });
    const insert = (id: number) => writer.evaluate(async ({ row, id }) => {
        const { open, allow } = window.revisionTest;
        const cache = await open();
        const revisionId = String(id).padStart(64, '0');
        const inserted = await cache.stores().queue.insert({ ...row, revisionId }, allow);
        cache.db.close();
        return inserted;
    }, { row: first, id });
    expect(await insert(1)).toBe(true);
    await expect(page.locator('body')).toHaveText('waiting');
    expect(await insert(1)).toBe(false);
    expect(await insert(2)).toBe(true);
    await page.evaluate(() => window.dispatchEvent(new Event('release')));
    await expect(page.locator('body')).toHaveText('waiting 11');
    await page.evaluate(() => window.dispatchEvent(new Event('stop')));
    expect(await insert(3)).toBe(true);
    await page.reload();
    const restored = await page.evaluate(async () => {
        const { open, file, vault, observeOutbox } = window.revisionTest;
        const cache = await open();
        const controller = new AbortController();
        return new Promise<string[]>(resolve => {
            observeOutbox(cache.db, file, vault, controller.signal, async key => {
                controller.abort();
                const rows = await cache.stores().queue.list(vault, key);
                resolve(rows.map(row => row.revisionId));
            });
        });
    });
    expect(restored).toEqual(['3'.padStart(64, '0')]);
});

test('a failed destination keeps its rows while another completes and the next resume retries only outstanding work', { tag: '@queue-smoke' },
    async ({ page }) => {
        await loadStorage(page);
        const result = await page.evaluate(async () => {
            const { open, file, vault, signer, nonce, observeOutbox, allow, savedReport } = window.revisionTest;
            const cache = await open();
            await cache.save();
            const row = async () => ({
                peer: (await signer()).publicKey, vaultId: vault, grantId: nonce(), revisionId: nonce(), entryId: nonce()
            });
            const [interrupted, other] = await Promise.all([row(), row()]);
            await cache.authorizeStorage([interrupted, other]);
            const { queue } = cache.stores();
            await queue.insert(interrupted, allow);
            await queue.insert(other, allow);
            const calls: string[] = [];
            const controller = new AbortController();
            let ready!: () => void, done!: () => void;
            const first = new Promise<void>(resolve => { ready = resolve; });
            const retry = new Promise<void>(resolve => { done = resolve; });
            let failed = false;
            observeOutbox(cache.db, file, vault, controller.signal, async key => {
                calls.push(key === interrupted.peer ? 'first' : 'second');
                if (key === interrupted.peer && !failed) {
                    failed = true;
                    throw Error('interrupted');
                }
                if (key === other.peer) {
                    await queue.remove(other, allow);
                    ready();
                } else {
                    await queue.remove(interrupted, allow);
                    done();
                }
            });
            await first;
            const before = (await savedReport(cache.db, file, vault)).queued;
            window.dispatchEvent(new Event('pageshow'));
            await retry;
            controller.abort();
            return { calls, before, after: (await savedReport(cache.db, file, vault)).queued };
        });
        expect(result).toEqual({ calls: ['first', 'second', 'first'], before: 1, after: 0 });
    });

test('new work for another destination starts while the first one is still waiting', async ({ page }) => {
    await loadStorage(page);
    const result = await page.evaluate(async () => {
        const { open, file, vault, signer, nonce, observeOutbox, allow, pendingDestinations } = window.revisionTest;
        const cache = await open();
        const controller = new AbortController();
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        try {
            await cache.save();
            const row = async () => ({
                peer: (await signer()).publicKey, vaultId: vault, grantId: nonce(), revisionId: nonce(), entryId: nonce()
            });
            const [slow, ready] = await Promise.all([row(), row()]);
            await cache.authorizeStorage([slow, ready]);
            const { queue } = cache.stores();
            await queue.insert(slow, allow);
            const calls: string[] = [];
            await new Promise<void>((resolve, reject) => {
                observeOutbox(cache.db, file, vault, controller.signal, async peer => {
                    calls.push(peer === slow.peer ? 'slow' : 'ready');
                    if (peer === slow.peer) {
                        await queue.insert(ready, allow).catch(reject);
                        await held;
                    } else {
                        await queue.remove(ready, allow).then(() => resolve(), reject);
                    }
                });
            });
            const pending = await pendingDestinations(cache.db, file, vault);
            return { calls, pending, slow: slow.peer };
        } finally {
            controller.abort();
            release();
            cache.db.close();
        }
    });
    expect(result.calls).toEqual(['slow', 'ready']);
    expect(result.pending).toEqual([result.slow]);
});

test('a mismatched queue key isolates one destination across reopens until its row is repaired', async ({ page }) => {
    await loadStorage(page);
    const seeded = await page.evaluate(async () => {
        const { open, file, vault, signer, nonce, allow, fileRecords } = window.revisionTest;
        const cache = await open();
        await cache.save();
        const records = fileRecords(file, 'revisions', vault, 'queue');
        const row = async () => ({
            peer: (await signer()).publicKey, vaultId: vault, grantId: nonce(),
            revisionId: '1'.repeat(64), entryId: nonce()
        });
        const [first, healthy] = await Promise.all([row(), row()]);
        await cache.authorizeStorage([first, healthy]);
        const { queue } = cache.stores();
        await queue.insert(first, allow);
        await queue.insert(healthy, allow);
        // The cursor sees a valid row before the mismatch for the same destination.
        const broken = { ...first, revisionId: '2'.repeat(64), entryId: nonce() };
        const wrongKey = records.key(first.peer, '3'.repeat(64));
        await cache.edit(store => store.add(broken, wrongKey));
        cache.db.close();
        return { first, healthy, broken, wrongKey, firstKey: records.key(first.peer, first.revisionId) };
    });

    async function resume(expected: string) {
        await page.reload();
        const result = await page.evaluate(async () => {
            const { open, file, vault, pendingDestinations, observeOutbox, allow } = window.revisionTest;
            const cache = await open();
            const controller = new AbortController();
            try {
                const pending = await pendingDestinations(cache.db, file, vault);
                if (!pending.length) throw Error('expected a resumable destination');
                const calls: string[] = [];
                await new Promise<void>(resolve => {
                    observeOutbox(cache.db, file, vault, controller.signal, async key => {
                        calls.push(key);
                        resolve();
                    });
                });
                const { queue } = cache.stores();
                const rows = await queue.list(vault, calls[0]);
                for (const row of rows) {
                    if (!await queue.remove(row, allow)) throw Error('duplicate retirement');
                }
                return { pending, calls, rows };
            } finally {
                controller.abort();
                cache.db.close();
            }
        });
        expect(result.pending).toEqual([expected]);
        expect(result.calls).toEqual([expected]);
        return result.rows;
    }

    const { first, healthy, broken, firstKey, wrongKey } = seeded;
    expect(await resume(healthy.peer)).toEqual([healthy]);
    const retained = await page.evaluate(async ({ broken, wrongKey }) => {
        const { open, file, vault, fileRecords, savedReport, failure } = window.revisionTest;
        const cache = await open();
        const records = fileRecords(file, 'revisions', vault, 'queue');
        const message = await failure(savedReport(cache.db, file, vault));
        const keys = await cache.keys(records.range());
        const rows = await cache.values(records.range());
        await cache.edit(store => {
            store.delete(wrongKey);
            store.add(broken, records.key(broken.peer, broken.revisionId));
        });
        cache.db.close();
        return { message, keys, rows };
    }, { broken, wrongKey });
    expect(retained).toEqual({ message: 'wrong queue key', keys: [firstKey, wrongKey], rows: [first, broken] });
    expect(await resume(first.peer)).toEqual([first, broken]);
    expect(await page.evaluate(async () => {
        const { open, file, vault, savedReport } = window.revisionTest;
        const cache = await open();
        const { queued } = await savedReport(cache.db, file, vault);
        cache.db.close();
        return queued;
    })).toBe(0);
});
