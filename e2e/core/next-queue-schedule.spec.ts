import { expect, test, type Page } from '@playwright/test';
import { loadStorage } from './revision-fixture';

async function holdQueue(page: Page) {
    await loadStorage(page);
    await page.evaluate(async () => {
        const { scheduleVaultQueue, open, file, vault } = window.revisionTest;
        const cache = await open();
        await cache.save();
        await new Promise<void>(held => {
            const wake = scheduleVaultQueue(cache.db.name, file, vault, new AbortController().signal, async () => {
                held();
                await new Promise<void>(resolve => window.addEventListener('release', () => resolve(), { once: true }));
            });
            void wake();
        });
    });
}

test('waiting wakes coalesce and a save during a pass schedules a fresh read', async ({ page, context }) => {
    await holdQueue(page);
    const other = await context.newPage();
    await loadStorage(other);
    const passes = other.evaluate(async () => {
        const { scheduleVaultQueue, open, file, vault } = window.revisionTest;
        const cache = await open();
        let calls = 0;
        let later: Promise<void> | undefined;
        const wake = scheduleVaultQueue(cache.db.name, file, vault, new AbortController().signal, async () => {
            if (++calls === 1) later = wake();
        });
        const first = wake();
        const shared = first === wake();
        await first;
        await later;
        return { calls, shared };
    });
    await expect.poll(() => page.evaluate(async () => (await navigator.locks.query()).pending?.length)).toBe(1);
    await page.evaluate(() => window.dispatchEvent(new Event('release')));
    expect(await passes).toEqual({ calls: 2, shared: true });
});

test('a cancelled waiter never drains and other vaults remain available', async ({ page, context }) => {
    await holdQueue(page);
    const other = await context.newPage();
    await loadStorage(other);
    const result = await other.evaluate(async () => {
        const { scheduleVaultQueue, open, file, vault } = window.revisionTest;
        const cache = await open();
        const calls: string[] = [];
        const controller = new AbortController();
        const run = (id: string) => scheduleVaultQueue(cache.db.name, file, id, controller.signal,
            async () => { calls.push(id); })();
        const blocked = run(vault).catch(error => error.name);
        await run('other');
        controller.abort();
        return { calls, error: await blocked };
    });
    expect(result).toEqual({ calls: ['other'], error: 'AbortError' });
});

test('two tabs resume a persisted queue after its owner closes and only one sees work', { tag: '@queue-smoke' }, async ({ page, context }) => {
    await holdQueue(page);
    const peer = await page.evaluate(async () => {
        const { open, vault, nonce, allow, signer } = window.revisionTest;
        const cache = await open();
        const entry = {
            peer: (await signer()).publicKey, vaultId: vault, grantId: nonce(), revisionId: nonce(), entryId: nonce()
        };
        await cache.authorizeStorage([entry]);
        const { queue } = cache.stores();
        if (!await queue.insert(entry, allow)) throw Error('expected a new task');
        return entry.peer;
    });
    const tabs = await Promise.all([context.newPage(), context.newPage()]);
    await Promise.all(tabs.map(loadStorage));
    const resume = (tab: Page) => tab.evaluate(async key => {
        const { open, file, vault, scheduleVaultQueue, allow } = window.revisionTest;
        const cache = await open();
        const { queue } = cache.stores();
        let seen = 0;
        const wake = scheduleVaultQueue(cache.db.name, file, vault, new AbortController().signal, async () => {
            const rows = await queue.list(vault, key);
            seen += rows.length;
            // Simulate local completion only. No delivery receipt is created.
            for (const row of rows) {
                if (!await queue.remove(row, allow)) throw Error('duplicate task');
            }
        });
        await wake();
        return seen;
    }, peer);
    const resumed = Promise.all(tabs.map(resume));
    await expect.poll(() => page.evaluate(async () => (await navigator.locks.query()).pending?.length)).toBe(2);
    await page.close();
    expect((await resumed).sort()).toEqual([0, 1]);
    await tabs[0].reload();
    expect(await resume(tabs[0])).toBe(0);
});

test('two history repairs waiting behind the queue read each missing payload once', { tag: '@queue-smoke' }, async ({ page, context }) => {
    await holdQueue(page);
    const ids = await page.evaluate(async () => {
        const { open, allow, snapshot } = window.revisionTest;
        const backup = await open('backup');
        await backup.save();
        const source = backup.stores().snapshots;
        const root = await snapshot(Uint8Array.of(2).buffer);
        const next = await snapshot(Uint8Array.of(3).buffer, [root.revision.revisionId]);
        for (const version of [next, root]) await source.putIfAbsent(version, allow);
        backup.db.close();
        return [root.revision.revisionId, next.revision.revisionId];
    });
    const tabs = await Promise.all([context.newPage(), context.newPage()]);
    await Promise.all(tabs.map(loadStorage));
    const results = Promise.all(tabs.map(tab => tab.evaluate(async () => {
        const { completeBrowserHistory, open, file, vault, allow } = window.revisionTest;
        const target = await open(), backup = await open('backup');
        const source = backup.stores().snapshots;
        const reads: string[] = [];
        try {
            const report = await completeBrowserHistory(target.db, file, vault, {
                list: source.list,
                read(scope, id) {
                    reads.push(id);
                    return source.read(scope, id);
                }
            }, new AbortController().signal, allow);
            return { ...report, reads };
        } finally {
            target.db.close();
            backup.db.close();
        }
    })));
    await expect.poll(() => page.evaluate(async () => (await navigator.locks.query()).pending?.length)).toBe(2);
    await page.evaluate(() => window.dispatchEvent(new Event('release')));
    const complete = { heads: [ids[1]], missing: [], pending: [] };
    expect((await results).sort((a, b) => a.copied.length - b.copied.length)).toEqual([
        { ...complete, copied: [], reads: [] },
        { ...complete, copied: ids, reads: ids }
    ]);
});

test('retry delays release the vault for another tab but keep the same destination queued', async ({ page, context }) => {
    const other = await context.newPage();
    await Promise.all([loadStorage(page), loadStorage(other)]);
    const first = await page.evaluate(async () => {
        const { open, signer, nonce, vault, allow } = window.revisionTest;
        const cache = await open();
        await cache.save();
        const row = {
            peer: (await signer()).publicKey, vaultId: vault, grantId: nonce(), revisionId: nonce(), entryId: nonce()
        };
        await cache.authorizeStorage([row]);
        await cache.stores().queue.insert(row, allow);
        cache.db.close();
        return row.peer;
    });
    const owner = page.evaluate(async peer => {
        const { open, file, vault, scheduleDestinationQueue, allow } = window.revisionTest;
        const cache = await open();
        const { queue } = cache.stores();
        const counts: number[] = [];
        const wake = scheduleDestinationQueue(cache.db.name, file, vault, peer, new AbortController().signal, attempt =>
            async () => {
                await attempt(async () => {
                    counts.push((await queue.list(vault, peer)).length);
                });
                document.body.append('waiting');
                await new Promise<void>(resolve => window.addEventListener('retry', () => resolve(), { once: true }));
                await attempt(async () => {
                    const rows = await queue.list(vault, peer);
                    counts.push(rows.length);
                    for (const row of rows) await queue.remove(row, allow);
                });
            });
        await wake();
        cache.db.close();
        return counts;
    }, first);
    await expect(page.locator('body')).toHaveText('waiting');
    const others = other.evaluate(async peer => {
        const { open, file, vault, scheduleDestinationQueue } = window.revisionTest;
        const cache = await open();
        const { signal } = new AbortController();
        const resume = (key: string, run: () => Promise<void>) =>
            scheduleDestinationQueue(cache.db.name, file, vault, key, signal, attempt => () => attempt(run))();
        let seen = -1;
        const duplicate = resume(peer, async () => {
            seen = (await cache.stores().queue.list(vault, peer)).length;
        });
        await resume('independent', async () => {
            document.body.append('writing');
            await new Promise<void>(resolve => window.addEventListener('release', () => resolve(), { once: true }));
        });
        await duplicate;
        cache.db.close();
        return seen;
    }, first);
    await expect(other.locator('body')).toHaveText('writing');
    const pending = () => page.evaluate(async () => (await navigator.locks.query()).pending?.length);
    await expect.poll(pending).toBe(1);
    await page.evaluate(() => window.dispatchEvent(new Event('retry')));
    // The duplicate waits for the destination, the retry waits for the vault.
    await expect.poll(pending).toBe(2);
    await other.evaluate(() => window.dispatchEvent(new Event('release')));
    expect(await owner).toEqual([1, 1]);
    expect(await others).toBe(0);
});

test('wakes coalesce until the first queue read even after obtaining the destination slot', async ({ page, context }) => {
    await holdQueue(page);
    const other = await context.newPage();
    await loadStorage(other);
    const result = other.evaluate(async () => {
        const { scheduleDestinationQueue, open, file, vault } = window.revisionTest;
        const cache = await open();
        let reads = 0, queued!: () => void;
        const ready = new Promise<void>(resolve => { queued = resolve; });
        const wake = scheduleDestinationQueue(cache.db.name, file, vault, 'local', new AbortController().signal,
            attempt => async () => {
                const pass = attempt(async () => { reads++; });
                queued();
                await pass;
            });
        const first = wake();
        await ready;
        const second = wake();
        document.body.append('queued');
        await Promise.all([first, second]);
        cache.db.close();
        return { shared: first === second, reads };
    });
    await expect(other.locator('body')).toHaveText('queued');
    await page.evaluate(() => window.dispatchEvent(new Event('release')));
    expect(await result).toEqual({ shared: true, reads: 1 });
});

test('without Web Locks a cancelled destination releases its place while a local repair is busy', async ({ page }) => {
    await loadStorage(page);
    const result = await page.evaluate(async () => {
        Object.defineProperty(navigator, 'locks', { value: undefined });
        const { scheduleVaultQueue, scheduleDestinationQueue, file, vault } = window.revisionTest;
        const { signal } = new AbortController();
        const cancelled = new AbortController();
        const calls: string[] = [];
        let release!: () => void, queued!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        const ready = new Promise<void>(resolve => { queued = resolve; });
        const repair = scheduleVaultQueue('local', file, vault, signal, async () => { await held; })();
        const start = (label: string, owner: AbortSignal) =>
            scheduleDestinationQueue('local', file, vault, 'first', owner, attempt => async () => {
                calls.push(label);
                const pass = attempt(async () => { calls.push(label + ' wrote'); });
                queued();
                await pass;
            })();
        const paused = start('paused', cancelled.signal).then(() => 'ran', error => error.name);
        await ready;
        const next = start('next', signal);
        cancelled.abort();
        const error = await paused;
        release();
        await Promise.all([repair, next]);
        return { error, calls };
    });
    expect(result).toEqual({ error: 'AbortError', calls: ['paused', 'next', 'next wrote'] });
});

test('a failed pass releases the slot for a retry', async ({ page }) => {
    await loadStorage(page);
    const calls = await page.evaluate(async () => {
        const { scheduleVaultQueue, open, file, vault, failure } = window.revisionTest;
        const cache = await open();
        let attempts = 0;
        const wake = scheduleVaultQueue(cache.db.name, file, vault, new AbortController().signal, async () => {
            if (++attempts === 1) throw Error('interrupted');
        });
        const reason = await failure(wake());
        await wake();
        return { reason, attempts };
    });
    expect(calls).toEqual({ reason: 'interrupted', attempts: 2 });
});

test('without Web Locks, one page still serializes the same vault and skips cancelled work', async ({ page }) => {
    await loadStorage(page);
    const result = await page.evaluate(async () => {
        Object.defineProperty(navigator, 'locks', { value: undefined });
        const { scheduleVaultQueue, file, vault, failure } = window.revisionTest;
        const calls: string[] = [];
        let release!: () => void, started!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        const ready = new Promise<void>(resolve => { started = resolve; });
        const active = new AbortController(), cancelled = new AbortController();
        const owner = scheduleVaultQueue('local', file, vault, active.signal, async () => {
            calls.push('owner');
            started();
            await held;
            throw Error('interrupted');
        });
        const attempt = failure(owner());
        await ready;
        const start = (id: string, label: string, signal = active.signal) =>
            scheduleVaultQueue('local', file, id, signal, async () => { calls.push(label); });
        const stopped = start(vault, 'cancelled', cancelled.signal)().then(() => 'ran', error => error.name);
        const resume = start(vault, 'resumed');
        const pending = resume();
        const shared = pending === resume();
        cancelled.abort();
        await start('other', 'independent')();
        const before = calls.slice();
        const reason = await stopped;
        release();
        await pending;
        return { before, reason, shared, calls, error: await attempt };
    });
    expect(result).toEqual({
        before: ['owner', 'independent'], reason: 'AbortError', shared: true,
        calls: ['owner', 'independent', 'resumed'], error: 'interrupted'
    });
});
