import { expect, test, type Page } from '@playwright/test';
import { revisionFixture } from './revision-fixture';

const loadState = revisionFixture('state');
test.beforeEach(async ({ page }) => {
    page.on('pageerror', error => { throw error; });
    await loadState(page);
    await page.evaluate(() => window.revisionState.save(1));
});

test('a commit owns its replacement bytes and keeps the last version across metadata edits', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { file, bytes, update, versions } = window.revisionState;
        const next = bytes(2);
        const commit = update(file, () => {}, bytes(1), next);
        new Uint8Array(next)[0] = 3;
        await commit;
        const before = await versions();
        await update(file, () => {});
        return { before, after: await versions() };
    });
    expect(result.before).toEqual({ current: 2, previous: 1 });
    expect(result.after).toEqual(result.before);
});

test('mutating an outdated baseline while the database opens cannot replace the saved file', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { file, bytes, update, versions } = window.revisionState;
        const stale = bytes(0);
        const attempt = update(file, () => {}, stale, bytes(2));
        new Uint8Array(stale)[0] = 1;
        const outcome = await attempt.then(() => 'committed', err => err.message);
        return { outcome, ...await versions() };
    });
    expect(result).toEqual({ outcome: 'changed on disk', current: 1, previous: undefined });
});

test('a failed child write rolls back the whole commit even when a database listener handles the error', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { file, bytes, update, versions, cacheDb } = window.revisionState;
        const db = await cacheDb();
        db.addEventListener('error', event => event.preventDefault());
        const outcome = await update(file, (_, store) => {
            store.add('first', [file, 'test']);
            store.add('duplicate', [file, 'test']);
        }, bytes(1), bytes(2)).then(() => 'committed', err => err.name);
        const child = await new Promise(resolve => {
            const req = db.transaction('files').objectStore('files').get([file, 'test']);
            req.onsuccess = () => resolve(req.result);
        });
        return { outcome, child, ...await versions() };
    });
    expect(result).toEqual({ outcome: 'ConstraintError', child: undefined, current: 1, previous: undefined });
});

test('another tab removing the file retires outstanding metadata writers', async ({ page, context }) => {
    const other = await context.newPage();
    await loadState(other);
    await other.evaluate(() => window.revisionState.remove());
    const result = await page.evaluate(async () => {
        const { file, update, bytes, state } = window.revisionState;
        let called = false;
        const outcome = await update(file, record => {
            called = true;
            record.previous = bytes(2);
        }).then(() => 'committed', err => err.message);
        return { outcome, called, record: await state(file) };
    });
    expect(result).toEqual({ outcome: 'file no longer stored', called: false, record: { peers: [] } });
});

test('two tabs committing against one baseline have exactly one winner after reopening', { tag: '@queue-smoke' }, async ({ page, context }) => {
    const other = await context.newPage();
    await loadState(other);
    const results = await Promise.all([page, other].map((tab, index) => tab.evaluate(async value => {
        const { file, update, bytes } = window.revisionState;
        return update(file, () => {}, bytes(1), bytes(value)).then(() => value, error => error.message);
    }, index + 2)));
    const winner = results.find(value => typeof value === 'number');
    expect([2, 3]).toContain(winner);
    expect(results.filter(value => value === 'changed on disk')).toHaveLength(1);
    await other.close();
    await page.reload();
    expect(await page.evaluate(() => window.revisionState.versions())).toEqual({ current: winner, previous: 1 });
});

test('retrying the current version preserves the last distinct recovery copy', async ({ page }) => {
    await page.evaluate(async () => {
        const { file, update, bytes } = window.revisionState;
        await update(file, () => {}, bytes(1), bytes(2));
        await update(file, () => {}, bytes(2), bytes(2));
    });
    await page.reload();
    expect(await page.evaluate(() => window.revisionState.versions())).toEqual({ current: 2, previous: 1 });
});

test('a change after staging the replacement rolls back both versions', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { file, update, bytes, versions } = window.revisionState;
        let valid = true;
        const check = () => { if (!valid) throw Error('selection changed'); };
        const outcome = await update(file, (_, store) => {
            store.getKey(file).onsuccess = () => { valid = false; };
        }, bytes(1), bytes(2), check).then(() => 'committed', err => err.message);
        return { outcome, ...await versions() };
    });
    expect(result).toEqual({ outcome: 'selection changed', current: 1, previous: undefined });
});

test('a failed metadata transaction never announces recovery data to report observers', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { file, cacheDb, watchReport, update, bytes, versions } = window.revisionState;
        // The local fallback is synchronous, so a subsequent read is a barrier for all callbacks.
        Object.defineProperty(window, 'BroadcastChannel', { value: undefined });
        let updates = 0;
        const stop = watchReport(await cacheDb(), file, () => { updates++; });
        const error = await update(file, (record, store) => {
            record.previous = bytes(2);
            store.add('duplicate', file);
        }).then(() => 'committed', err => err.name);
        const before = await versions();
        const rolledBack = updates;
        await update(file, record => { record.previous = bytes(3); });
        const after = await versions();
        stop();
        return { error, before, rolledBack, after, updates };
    });
    expect(result).toEqual({
        error: 'ConstraintError', before: { current: 1, previous: undefined }, rolledBack: 0,
        after: { current: 1, previous: 3 }, updates: 1
    });
});

async function forkHistory(page: Page) {
    return page.evaluate(async () => {
        const { configureQueue, restoreRevision, editor, bytes, inspectQueue } = window.revisionState;
        await configureQueue();
        const base = await restoreRevision(1, 1);
        const local = await editor();
        try { await local.commit(bytes(2)); }
        finally { local.dispose(); }
        const target = await restoreRevision(3, 3, [base]);
        const { head } = await inspectQueue();
        if (!head) throw Error('missing local head');
        return { base, local: head, target };
    });
}

// Keep the transaction checks captured at preview time in the originating tab.
async function previewMerge(page: Page) {
    return page.evaluateHandle(async () => {
        const { inspectBranch, commitBranch, bytes } = window.revisionState;
        const review = await inspectBranch(2);
        if (review?.kind !== 'merge') throw Error('expected a merge review');
        const { base, local, target } = review;
        return {
            plan: { base, local, target },
            commit: (value: number) => commitBranch(review, bytes(2), bytes(value), () => {})
                .then(() => value, (error: Error) => error.message)
        };
    });
}

test('a third branch in another tab invalidates a preview without changing the file or queue', async ({ page, context }) => {
    const plan = await forkHistory(page);
    const preview = await previewMerge(page);
    expect(await preview.evaluate(merge => merge.plan)).toEqual(plan);
    const other = await context.newPage();
    await loadState(other);
    const before = await other.evaluate(async base => {
        const { restoreRevision, inspectQueue, versions } = window.revisionState;
        await restoreRevision(4, 4, [base]);
        return { queue: await inspectQueue(), versions: await versions() };
    }, plan.base);
    expect(before.queue).toMatchObject({ bytes: [2], payloads: 4, tasks: 2, pending: [[plan.local], [plan.local]] });
    expect(await page.evaluate(() => window.revisionState.inspectBranch(2))).toBeUndefined();
    expect(await preview.evaluate(merge => merge.commit(5))).toBe('history changed');
    await page.reload();
    expect(await page.evaluate(() => window.revisionState.inspectQueue())).toEqual(before.queue);
    expect(await page.evaluate(() => window.revisionState.versions())).toEqual(before.versions);
});

test('two tabs merging the same branches commit one two-parent revision and queue it once', async ({ page, context }) => {
    const plan = await forkHistory(page);
    const other = await context.newPage();
    await loadState(other);
    const previews = await Promise.all([page, other].map(previewMerge));
    for (const preview of previews) expect(await preview.evaluate(merge => merge.plan)).toEqual(plan);
    const results = await Promise.all(previews.map((preview, index) =>
        preview.evaluate((merge, value) => merge.commit(value), index + 4)));
    const winner = results.find(value => typeof value === 'number');
    expect([4, 5]).toContain(winner);
    expect(results).toContain('changed on disk');
    await other.close();
    await page.reload();
    expect(await page.evaluate(() => window.revisionState.versions())).toEqual({ current: winner, previous: 2 });
    const { head, history, ...report } = await page.evaluate(() => window.revisionState.inspectQueue());
    expect(head).toEqual(expect.any(String));
    const pending = [plan.local, head].sort();
    expect(report).toEqual({ bytes: [winner], payloads: 4, tasks: 4, pending: [pending, pending] });
    expect(history).toHaveLength(4);
    expect(history).toEqual(expect.arrayContaining([
        { id: plan.base, parents: [], bytes: [1] },
        { id: plan.local, parents: [plan.base], bytes: [2] },
        { id: plan.target, parents: [plan.base], bytes: [3] },
        { id: head, parents: [plan.local, plan.target].sort(), bytes: [winner] }
    ]));
    expect(await page.evaluate(value => window.revisionState.inspectBranch(value), winner)).toBeUndefined();
});

test('a merge requires the opened bytes, local head and cached file to agree', async ({ page }) => {
    await forkHistory(page);
    expect(await page.evaluate(() => window.revisionState.inspectBranch())).toBeUndefined();
    expect(await page.evaluate(() => window.revisionState.inspectBranch(3))).toBeUndefined();
    await page.evaluate(() => window.revisionState.save(3));
    expect(await page.evaluate(() => window.revisionState.inspectBranch(2))).toBeUndefined();
    expect(await page.evaluate(() => window.revisionState.inspectBranch(3))).toBeUndefined();
});

test('matching a restored branch by its bytes alone cannot establish a local head for review', async ({ page }) => {
    await page.evaluate(async () => {
        const { restoreRevision } = window.revisionState;
        const base = await restoreRevision(9, 1);
        await restoreRevision(1, 2, [base]);
        await restoreRevision(3, 3, [base]);
    });
    expect(await page.evaluate(() => window.revisionState.inspectBranch(1))).toBeUndefined();
    expect((await page.evaluate(() => window.revisionState.inspectQueue())).head).toBeUndefined();
});

test('a descendant can only replace the primary with its exact bytes and never adds queue rows', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { bytes, editor, configureQueue, restoreRevision, inspectQueue, inspectBranch, commitBranch, versions } =
            window.revisionState;
        await configureQueue();
        const local = await editor();
        try { await local.commit(bytes(2)); }
        finally { local.dispose(); }
        const parent = (await inspectQueue()).head!;
        const target = await restoreRevision(3, 3, [parent]);
        const review = await inspectBranch(2);
        if (review?.kind !== 'advance' || review.target !== target) throw Error('missing descendant');
        const before = await inspectQueue();
        const rejected = await commitBranch(review, bytes(2), bytes(4), () => {})
            .then(() => false, () => true);
        const unchanged = await inspectQueue();
        const replacement = bytes(3);
        const accepted = commitBranch(review, bytes(2), replacement, () => {});
        new Uint8Array(replacement)[0] = 5;
        await accepted;
        return { target, before, rejected, unchanged, after: await inspectQueue(), versions: await versions() };
    });
    expect(result.rejected).toBe(true);
    expect(result.unchanged).toEqual(result.before);
    expect(result.versions).toEqual({ current: 3, previous: 2 });
    expect(result.after).toEqual({ ...result.before, head: result.target, bytes: [3] });
});

test('a single eligible descendant among multiple tips must be named and rechecked before adoption', async ({ page }) => {
    const { local, target } = await forkHistory(page);
    const result = await page.evaluate(async ({ local, target }) => {
        const { restoreRevision, inspectBranch, commitBranch, inspectMergeState, bytes } = window.revisionState;
        const descendant = await restoreRevision(4, 4, [local]);
        const implicit = await inspectBranch(2);
        const sibling = await inspectBranch(2, target);
        const named = await inspectBranch(2, descendant);
        if (named?.kind !== 'advance') throw Error('expected a named descendant');
        const latest = await restoreRevision(5, 5, [descendant]);
        const before = await inspectMergeState();
        const outcome = await commitBranch(named, bytes(2), bytes(4), () => {})
            .then(() => 'saved', error => error.message);
        const after = await inspectMergeState();
        return {
            implicit: implicit?.target, sibling: sibling?.target, before, after, outcome,
            stale: (await inspectBranch(2, descendant))?.target, latest, offered: (await inspectBranch(2, latest))?.target
        };
    }, { local, target });
    expect(result.implicit).toBeUndefined();
    expect(result.sibling).toBeUndefined();
    expect(result.outcome).toBe('history changed');
    expect(result.after).toEqual(result.before);
    expect(result.stale).toBeUndefined();
    expect(result.offered).toBe(result.latest);
});

async function previewMatchingMerges(page: Page) {
    const { base, local, target } = await forkHistory(page);
    const merge = await previewMerge(page);
    expect(await merge.evaluate(plan => plan.commit(4))).toBe(4);
    return page.evaluateHandle(async ({ base, parents }) => {
        const { restoreRevision, inspectBranch, rememberMatchingMerges, cacheDb, bytes } = window.revisionState;
        // Both decisions have identical bytes and parents, but distinct revision IDs.
        const other = await restoreRevision(4, 4, parents);
        const review = await inspectBranch(4);
        if (review?.kind !== 'compare' || review.target !== other) throw Error('expected parallel merges');
        const db = await cacheDb();
        return {
            base, local: review.local, other,
            confirm: () => rememberMatchingMerges(db, review, bytes(4), () => {})
        };
    }, { base, parents: [local, target] });
}

test('adoption after confirming a pair requires a descendant of both results', async ({ page }) => {
    const preview = await previewMatchingMerges(page);
    const result = await preview.evaluate(async ({ local, other, confirm }) => {
        const { restoreRevision, inspectBranch, commitBranch, inspectMergeState, bytes } = window.revisionState;
        await confirm();
        const partial = await restoreRevision(5, 5, [local]);
        const oneSide = await inspectBranch(4, partial);
        const combined = await restoreRevision(6, 6, [local, other]);
        const stillPartial = await inspectBranch(4, partial);
        const review = await inspectBranch(4, combined);
        if (review?.kind !== 'advance') throw Error('expected the combined version');
        const before = await inspectMergeState();
        await commitBranch(review, bytes(4), bytes(6), () => {});
        const after = await inspectMergeState();
        return { oneSide: oneSide?.target, stillPartial: stillPartial?.target, combined, before, after };
    });
    expect(result.oneSide).toBeUndefined();
    expect(result.stillPartial).toBeUndefined();
    expect(result.before.match).toHaveLength(2);
    expect(result.after).toEqual({
        match: undefined, versions: { current: 6, previous: 4 },
        queue: { ...result.before.queue, head: result.combined, bytes: [6] }
    });
});

async function previewNamedMerge(page: Page) {
    const preview = await previewMatchingMerges(page);
    const { base, local, other } = await preview.evaluate(async ({ confirm, base, local, other }) => {
        await confirm();
        return { base, local, other };
    });
    const named = await page.evaluateHandle(async base => {
        const { restoreRevision, inspectBranch, commitBranch, bytes } = window.revisionState;
        const third = await restoreRevision(5, 5, [base]);
        const review = await inspectBranch(4, third);
        if (review?.kind !== 'merge') throw Error('expected a named merge');
        return { third, commit: () => commitBranch(review, bytes(4), bytes(6), () => {}) };
    }, base);
    return { local, other, named };
}

test('a named merge cannot consume a comparison that changed after preview', async ({ page }) => {
    const { local, other, named } = await previewNamedMerge(page);
    const before = await page.evaluate(() => window.revisionState.inspectMergeState());
    expect(before.match).toEqual([local, other]);
    await page.evaluate(() => window.revisionState.removeMatch());
    expect(await named.evaluate(({ commit }) => commit().then(() => 'saved', error => error.message)))
        .toBe('matching version changed');
    expect(await page.evaluate(() => window.revisionState.inspectMergeState())).toEqual({ ...before, match: undefined });
});

test('parallel results with three shared parents can be compared without picking two as a base', async ({ page }) => {
    const { local, other, named } = await previewNamedMerge(page);
    const third = await named.evaluate(async ({ third, commit }) => {
        await commit();
        return third;
    });
    const result = await page.evaluate(async parents => {
        const { restoreRevision, inspectBranch, inspectMergeState } = window.revisionState;
        const target = await restoreRevision(7, 7, parents);
        const review = await inspectBranch(6);
        if (review?.kind !== 'compare') throw Error('expected a comparison');
        const { match, queue } = await inspectMergeState();
        const head = queue.history.find(row => row.id === queue.head);
        return { match, target, selected: review.target, bases: review.bases, parents: head?.parents };
    }, [local, other, third]);
    expect(result.match).toBeUndefined();
    expect(result.target).toBe(result.selected);
    expect(result.bases).toBeUndefined();
    expect(result.parents).toEqual([local, other, third].sort());
});

test('equal bytes on uneven descendants cannot be remembered as two direct merge decisions', async ({ page }) => {
    const preview = await previewMatchingMerges(page);
    const result = await preview.evaluate(async ({ local, other, confirm }) => {
        const { restoreRevision, editor, inspectBranch, inspectMergeState, bytes, cacheDb, rememberMatchingMerges } =
            window.revisionState;
        await confirm();
        const edit = await editor();
        await edit.commit(bytes(5));
        await edit.commit(bytes(6));
        const bases = [local, other].sort();
        const target = await restoreRevision(6, 7, bases);
        const review = await inspectBranch(6);
        if (review?.kind !== 'compare' || review.target !== target) throw Error('missing base comparison');
        const before = await inspectMergeState();
        const db = await cacheDb();
        let error: unknown;
        try { await rememberMatchingMerges(db, review, bytes(6), () => {}); }
        catch (failure) { error = (failure as Error).message; }
        return { bases, candidates: review.bases, before, after: await inspectMergeState(), error };
    });
    expect(result.candidates).toEqual(result.bases);
    expect(result.error).toBe('not parallel merges');
    expect(result.before.match).toBeUndefined();
    expect(result.after).toEqual(result.before);
});

test('a new head in another tab invalidates a pending match between parallel merges', async ({ page, context }) => {
    const preview = await previewMatchingMerges(page);
    const other = await context.newPage();
    await loadState(other);
    const before = await other.evaluate(async parent => {
        const { restoreRevision, inspectMergeState } = window.revisionState;
        await restoreRevision(5, 5, [parent]);
        return inspectMergeState();
    }, await preview.evaluate(pair => pair.other));
    expect(before.match).toBeUndefined();
    expect(before.versions).toEqual({ current: 4, previous: 2 });
    expect(before.queue.history).toHaveLength(6);
    const outcome = await preview.evaluate(pair => pair.confirm().then(() => 'confirmed', error => error.message));
    expect(outcome).toBe('history changed');
    await page.reload();
    expect(await page.evaluate(() => window.revisionState.inspectMergeState())).toEqual(before);
});

test('losing a match aborts a prepared save and the retry uses only the local parent', async ({ page }) => {
    const preview = await previewMatchingMerges(page);
    const before = await page.evaluate(() => window.revisionState.inspectMergeState());
    expect(before.match).toBeUndefined();
    const pair = await preview.evaluate(async ({ local, other, confirm }) => {
        await confirm();
        return [local, other];
    });
    expect(await page.evaluate(() => window.revisionState.inspectMergeState())).toEqual({ ...before, match: pair });
    const outcome = await page.evaluate(async () => {
        const { editor, bytes, removeMatch } = window.revisionState;
        const local = await editor({ prepared: removeMatch });
        try { return await local.commit(bytes(5)).then(() => 'committed', error => error.message); }
        finally { local.dispose(); }
    });
    expect(outcome).toBe('matching version changed');
    await page.reload();
    expect(await page.evaluate(() => window.revisionState.inspectMergeState())).toEqual(before);
    await page.evaluate(async () => {
        const { editor, bytes } = window.revisionState;
        const local = await editor();
        try { await local.commit(bytes(6)); }
        finally { local.dispose(); }
    });
    const { head, history, ...report } = await page.evaluate(() => window.revisionState.inspectQueue());
    expect(head).toEqual(expect.any(String));
    expect(history.filter(row => row.id !== head)).toEqual(before.queue.history);
    expect(history).toContainEqual({ id: head, parents: [before.queue.head], bytes: [6] });
    expect(report).toEqual({
        bytes: [6], payloads: before.queue.payloads + 1, tasks: before.queue.tasks + 2,
        pending: before.queue.pending.map(ids => [...ids, head].sort())
    });
});
