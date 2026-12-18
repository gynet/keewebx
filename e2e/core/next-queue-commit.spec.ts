import { expect, test, type Page } from '@playwright/test';
import { revisionFixture } from './revision-fixture';

const loadState = revisionFixture('state');
const inspect = (page: Page) => page.evaluate(() => window.revisionState.inspectQueue());
const empty = { bytes: [1], history: [], head: undefined, payloads: 0, tasks: 0, pending: [[], []] };

test.beforeEach(async ({ page }) => {
    page.on('pageerror', error => { throw error; });
    await loadState(page);
    await page.evaluate(async () => {
        const { save, configureQueue } = window.revisionState;
        await save(1);
        await configureQueue();
    });
});

test('two destinations share each local revision and an identical save adds no tasks', { tag: '@queue-smoke' }, async ({ page }) => {
    const first = await page.evaluate(async () => {
        const { editor, inspectQueue } = window.revisionState;
        const local = await editor();
        const data = Uint8Array.of(2, 0, 255);
        const commit = local.commit(data.buffer);
        data.fill(8);
        await commit;
        const report = await inspectQueue();
        await local.commit(Uint8Array.of(2, 0, 255).buffer);
        return report;
    });
    const id = first.head;
    expect(typeof id).toBe('string');
    expect(first).toEqual({
        bytes: [2, 0, 255], history: [{ id, parents: [], bytes: [2, 0, 255] }],
        head: id, payloads: 1, tasks: 2, pending: [[id], [id]]
    });
    await page.reload();
    expect(await inspect(page)).toEqual(first);
    await page.evaluate(async () => {
        const { editor, bytes } = window.revisionState;
        await (await editor()).commit(bytes(3));
    });
    const next = await inspect(page);
    const ids = [id, next.head].sort();
    expect(next.head).not.toBe(id);
    expect(next.history).toHaveLength(2);
    expect(next.history).toContainEqual(first.history[0]);
    expect(next.history).toContainEqual({ id: next.head, parents: [id], bytes: [3] });
    expect(next.pending).toEqual([ids, ids]);
    expect(next.tasks).toBe(4);
    expect(next.payloads).toBe(2);
});

test('a different cached file is never attributed to the previous local head', async ({ page }) => {
    await page.evaluate(async () => {
        const { editor, bytes, save } = window.revisionState;
        await (await editor()).commit(bytes(2));
        await save(8);
    });
    await page.reload();
    await page.evaluate(async () => {
        const { editor, bytes } = window.revisionState;
        await (await editor()).commit(bytes(3));
    });
    const report = await inspect(page);
    expect(report.history).toHaveLength(2);
    expect(report.history).toContainEqual({ id: report.head, parents: [], bytes: [3] });
});

async function expectFirstEdit(page: Page, parents: string[]) {
    const before = await inspect(page);
    expect(before.head).toBeUndefined();
    expect(before.tasks).toBe(0);
    expect(before.bytes).toEqual([1]);
    await page.reload();
    await page.evaluate(async () => {
        const { editor, bytes } = window.revisionState;
        await (await editor()).commit(bytes(2));
    });
    await page.reload();
    const { head, history, ...after } = await inspect(page);
    expect(head).toEqual(expect.any(String));
    expect(history.filter(row => row.id !== head)).toEqual(before.history);
    expect(history.filter(row => row.id === head)).toEqual([{ id: head, parents, bytes: [2] }]);
    expect(after).toEqual({ bytes: [2], payloads: before.payloads + 1, tasks: 2, pending: [[head], [head]] });
}

test('the first edit after restoring history uses the unique complete match across branches', async ({ page }) => {
    const match = await page.evaluate(async () => {
        const { restoreRevision } = window.revisionState;
        const root = await restoreRevision(9, 1);
        const matching = await restoreRevision(1, 2, [root]);
        await restoreRevision(8, 3, [root]);
        return matching;
    });
    await expectFirstEdit(page, [match]);
});

test('the first edit starts a new branch when two restored versions have identical bytes', async ({ page }) => {
    const ids = await page.evaluate(async () => {
        const { restoreRevision } = window.revisionState;
        return [await restoreRevision(1, 1), await restoreRevision(1, 2)];
    });
    expect(ids[0]).not.toBe(ids[1]);
    await expectFirstEdit(page, []);
});

for (const gap of ['parent', 'grandparent'] as const) {
    test('the first edit ignores a restored match with a missing ' + gap, async ({ page }) => {
        await page.evaluate(async gap => {
            const { restoreRevision } = window.revisionState;
            const missing = 'f'.repeat(64);
            const parent = gap === 'parent' ? missing : await restoreRevision(9, 1, [missing]);
            await restoreRevision(1, 2, [parent]);
        }, gap);
        await expectFirstEdit(page, []);
    });
}

test('the first edit ignores a restored version with different bytes', async ({ page }) => {
    await page.evaluate(() => window.revisionState.restoreRevision(8, 1));
    await expectFirstEdit(page, []);
});

test('a second matching version arriving during the first save invalidates its prepared parent', async ({ page }) => {
    const { outcome, retained } = await page.evaluate(async () => {
        const { editor, bytes, restoreRevision, inspectQueue } = window.revisionState;
        await restoreRevision(1, 1);
        let retained: Awaited<ReturnType<typeof inspectQueue>> | undefined;
        const local = await editor({
            async prepared() {
                await restoreRevision(1, 2);
                retained = await inspectQueue();
            }
        });
        const outcome = await local.commit(bytes(2)).then(() => 'committed', error => error.message);
        return { outcome, retained };
    });
    expect(outcome).toBe('history changed');
    expect(retained).toMatchObject({ bytes: [1], payloads: 1, tasks: 0, pending: [[], []] });
    expect(retained?.head).toBeUndefined();
    expect(retained?.history).toHaveLength(2);
    await page.reload();
    expect(await inspect(page)).toEqual(retained);
});

test('a clean link can only replace the browser copy it observed before serialization', async ({ page }) => {
    const changed = 'The browser copy changed. Reopen this vault before changing the linked file.';
    await page.evaluate(() => window.revisionState.replaceCachedCopy(1, 2));
    for (const prior of [1, undefined]) {
        const outcome = await page.evaluate(previous => window.revisionState.replaceCachedCopy(previous, 3)
            .then(() => 'committed', error => error.message), prior);
        expect(outcome).toBe(changed);
    }
    await page.reload();
    expect(await inspect(page)).toEqual({ ...empty, bytes: [2] });
});

test('a late cache replacement wins over a previously prepared save', async ({ page }) => {
    const outcome = await page.evaluate(async () => {
        const { editor, bytes, save } = window.revisionState;
        const local = await editor({ prepared: () => save(9) });
        return local.commit(bytes(2)).then(() => 'committed', error => error.message);
    });
    expect(outcome).toBe('changed on disk');
    await page.reload();
    expect(await inspect(page)).toEqual({ ...empty, bytes: [9] });
});

async function concurrentSaves(page: Page, other: Page, unobserved: boolean) {
    await loadState(other);
    const editors = await Promise.all([page, other].map(tab =>
        tab.evaluateHandle(unobserved => window.revisionState.editor({ unobserved }), unobserved)));
    const results = await Promise.all(editors.map((local, index) =>
        local.evaluate((editor, value) => editor.commit(window.revisionState.bytes(value))
            .then(() => value, error => error.message), index + 2)));
    const winner = results.find(result => typeof result === 'number');
    expect([2, 3]).toContain(winner);
    expect(results).toContain(unobserved ? 'The browser copy changed. Reopen this vault before saving.' : 'changed on disk');
    await other.close();
    await page.reload();
    return winner;
}

test('two tabs editing the same baseline commit exactly one version and its two tasks', async ({ page, context }) => {
    const winner = await concurrentSaves(page, await context.newPage(), false);
    const { head, ...report } = await inspect(page);
    expect(report).toEqual({
        bytes: [winner], history: [{ id: head, parents: [], bytes: [winner] }],
        payloads: 1, tasks: 2, pending: [[head], [head]]
    });
});

test('concurrent saves without an observer commit one primary file and no tasks', async ({ page, context }) => {
    const winner = await concurrentSaves(page, await context.newPage(), true);
    expect(await inspect(page)).toEqual({ ...empty, bytes: [winner] });
});

test('consecutive saves without an observer advance the browser copy without creating tasks', async ({ page }) => {
    const first = await page.evaluate(async () => {
        const { editor, bytes, inspectQueue } = window.revisionState;
        const local = await editor({ unobserved: true });
        await local.commit(bytes(2));
        const saved = await inspectQueue();
        await local.commit(bytes(3));
        return saved;
    });
    expect(first).toEqual({ ...empty, bytes: [2] });
    await page.reload();
    expect(await inspect(page)).toEqual({ ...empty, bytes: [3] });
});

test('an import interrupted before its first write can retry once storage returns', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { remove, editor, bytes, inspectQueue } = window.revisionState;
        await remove();
        const local = await editor({ pendingImport: 1 });
        await local.commit(bytes(2));
        const saved = await inspectQueue();
        await remove();
        const retry = await local.commit(bytes(3)).then(() => 'committed', () => 'rejected');
        return { saved, retry };
    });
    expect(result).toEqual({ saved: { ...empty, bytes: [2] }, retry: 'rejected' });
});

test('a stale tab without an observer cannot undo a replacement or removal in another tab', async ({ page, context }) => {
    const other = await context.newPage();
    await loadState(other);
    for (const change of ['replace', 'remove'] as const) {
        const stale = await page.evaluateHandle(() => window.revisionState.editor({ unobserved: true }));
        if (change === 'replace') await other.evaluate(() => window.revisionState.save(9));
        else await other.evaluate(() => window.revisionState.remove());
        const outcome = await stale.evaluate(editor => editor.commit(window.revisionState.bytes(2))
            .then(() => 'committed', error => error.message));
        expect(outcome).toBe('The browser copy changed. Reopen this vault before saving.');
        await page.reload();
        if (change === 'replace') {
            expect(await inspect(page)).toEqual({ ...empty, bytes: [9] });
        } else {
            const count = await page.evaluate(async () => {
                const { cacheDb, file } = window.revisionState;
                const store = (await cacheDb()).transaction('files').objectStore('files');
                return new Promise<number>((resolve, reject) => {
                    const request = store.count(file);
                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () => reject(request.error);
                });
            });
            expect(count).toBe(0);
        }
    }
});

test('stopping the queue does not let a stale tab overwrite a newer offline save', async ({ page, context }) => {
    const other = await context.newPage();
    await loadState(other);
    const stale = await other.evaluateHandle(() => window.revisionState.editor());
    await page.evaluate(async () => {
        const { editor, bytes } = window.revisionState;
        await (await editor()).commit(bytes(2));
    });
    const winner = await inspect(page);
    expect(winner.bytes).toEqual([2]);
    expect(winner.tasks).toBe(2);

    // Stop both destinations without reopening the second tab's editor.
    await page.evaluate(() => window.revisionState.stopQueue());
    const stopped = { ...winner, tasks: 0, pending: [[], []] };
    expect(await inspect(other)).toEqual(stopped);
    const outcome = await stale.evaluate(editor => editor.commit(window.revisionState.bytes(3))
        .then(() => 'committed', error => error.message));
    await other.reload();
    expect({ outcome, saved: await inspect(other) }).toEqual({ outcome: 'changed on disk', saved: stopped });

    await other.evaluate(async () => {
        const { editor, bytes } = window.revisionState;
        await (await editor()).commit(bytes(4));
    });
    await other.reload();
    expect(await inspect(other)).toEqual({ ...stopped, bytes: [4] });
});

test('a stopped queue still checks the saved bytes and destination selection inside the transaction', async ({ page }) => {
    const outcomes = await page.evaluate(async () => {
        const { editor, bytes, save, configureQueue, stopQueue } = window.revisionState;
        await stopQueue();
        const attempt = async (prepared: () => Promise<void>) => {
            const local = await editor({ prepared });
            return local.commit(bytes(2)).then(() => 'committed', error => error.message);
        };
        return [await attempt(() => save(9)), await attempt(configureQueue)];
    });
    expect(outcomes).toEqual(['changed on disk', 'storage selection changed']);
    await page.reload();
    expect(await inspect(page)).toEqual({ ...empty, bytes: [9] });
});

test('unregistering while a save is prepared leaves the file and queue untouched', async ({ page }) => {
    const outcome = await page.evaluate(async () => {
        const { editor, bytes } = window.revisionState;
        const local = await editor({ prepared: async (): Promise<void> => local.dispose() });
        return local.commit(bytes(2)).then(() => 'committed', error => error.message);
    });
    expect(outcome).toBe('Local save expired');
    await page.reload();
    expect(await inspect(page)).toEqual(empty);
});

test('reselecting destinations retires tasks prepared for the old selection', async ({ page }) => {
    const outcome = await page.evaluate(async () => {
        const { editor, bytes, configureQueue } = window.revisionState;
        const local = await editor({ prepared: configureQueue });
        return local.commit(bytes(2)).then(() => 'committed', error => error.message);
    });
    expect(outcome).toBe('storage selection changed');
    await page.reload();
    expect(await inspect(page)).toEqual(empty);
});

test('closing the editor during a write aborts the file and dependent records together', async ({ page }) => {
    const outcome = await page.evaluate(async () => {
        const { editor, bytes } = window.revisionState;
        const local = await editor({
            beforeWrite(store) {
                // Invalidate after the transaction started, before its first result.
                store.transaction.addEventListener('success', () => local.dispose(), { capture: true, once: true });
            }
        });
        return local.commit(bytes(2)).then(() => 'committed', error => error.message);
    });
    expect(outcome).toBe('Local save expired');
    await page.reload();
    expect(await inspect(page)).toEqual(empty);
});

test('a failed child write rolls back file bytes, revision payload and both tasks', async ({ page }) => {
    const failure = await page.evaluate(async () => {
        const { editor, bytes } = window.revisionState;
        let staged = 0;
        const local = await editor({
            beforeWrite(store) {
                // Duplicate the second task only after both insertions succeeded.
                // This instance belongs to the single transaction under test.
                const add = store.add.bind(store);
                store.add = (row, key) => {
                    const request = add(row, key);
                    if (Array.isArray(key) && key.includes('queue')) {
                        request.addEventListener('success', () => {
                            if (++staged === 2) add(row, key);
                        });
                    }
                    return request;
                };
            }
        });
        const outcome = await local.commit(bytes(2)).then(() => 'committed', error => error.name);
        return { outcome, staged };
    });
    expect(failure).toEqual({ outcome: 'ConstraintError', staged: 2 });
    await page.reload();
    expect(await inspect(page)).toEqual(empty);
});
