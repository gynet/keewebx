import { expect, test, type BrowserType, type Page, type TestInfo } from '@playwright/test';
import { loadStorage } from './revision-fixture';

function persistentSession(browser: BrowserType, info: TestInfo) {
    const profile = info.outputPath('offline-copies');
    return async function session<T>(work: (page: Page) => Promise<T>) {
        const context = await browser.launchPersistentContext(profile, {
            ...info.project.use.launchOptions, headless: true
        });
        try {
            const page = await context.newPage();
            await loadStorage(page);
            return await work(page);
        } finally {
            await context.close();
        }
    };
}

function seed(page: Page, partial: boolean) {
    return page.evaluate(async partial => {
        const { open, file, vault, allow, snapshot } = window.revisionTest;
        const source = await open('original');
        await source.save();
        const store = source.stores().snapshots;
        const root = await snapshot(Uint8Array.of(1, 0, 255).buffer);
        const left = await snapshot(Uint8Array.of(2, 0, 255).buffer, [root.revision.revisionId]);
        const right = await snapshot(Uint8Array.of(3, 0, 255).buffer, [root.revision.revisionId]);
        const tip = await snapshot(Uint8Array.of(4, 0, 255).buffer, [left.revision.revisionId]);
        const history = [root, left, right, tip];
        for (const version of history) await store.putIfAbsent(version, allow);

        // Preserve different current branches. In the partial case, the first
        // copy has only a tip and the second has its ancestors and a fork.
        for (const [name, current, order] of [
            ['first', tip, partial ? [tip] : history],
            ['second', right, partial ? [right, left, root] : history.slice().reverse()]
        ] as const) {
            const copy = await open(name);
            await copy.edit(records => records.put(current.bytes, file));
            for (const version of order) {
                const read = await store.read(vault, version.revision.revisionId);
                if (!read) throw Error('missing source revision');
                await copy.stores().snapshots.putIfAbsent(read, allow);
            }
            copy.db.close();
        }
        await source.remove(file);
        source.db.close();
        return {
            heads: [right.revision.revisionId, tip.revision.revisionId].sort(),
            history: history.map(({ revision, bytes }) => ({ revision, bytes: [...new Uint8Array(bytes)] }))
        };
    }, partial);
}

function inspect(page: Page, ids: string[], replay = false) {
    return page.evaluate(async ({ ids, replay }) => {
        const { open, file, vault, fileRecords, allow, revisionGraph } = window.revisionTest;
        const source = await open('original');
        const removed = await source.keys();
        source.db.close();
        const first = await open('first'), second = await open('second');
        const copies = [];
        const retries: (() => Promise<void>)[] = [];
        for (const [copy, sibling] of [[first, second], [second, first]]) {
            const store = copy.stores().snapshots;
            const target = sibling.stores().snapshots;
            const history = [];
            for (const id of ids) {
                const version = await store.read(vault, id);
                if (!version) throw Error('missing offline revision');
                history.push({ revision: version.revision, bytes: [...new Uint8Array(version.bytes)] });
                if (replay) retries.push(() => target.putIfAbsent(version, allow));
            }
            const graph = await revisionGraph(vault, await store.list(vault));
            const records = fileRecords(file, 'revisions', vault);
            const [current] = await copy.values(IDBKeyRange.only(file));
            if (!(current instanceof ArrayBuffer)) throw Error('missing local file');
            copies.push({
                current: [...new Uint8Array(current)], history, heads: graph.heads,
                missing: graph.missing, pending: graph.pending, count: graph.revisions.length,
                payloads: (await copy.keys(records.range('payload'))).length
            });
        }
        // Check both stores before replay so a retry cannot repair
        // a missing row and conceal an incomplete offline copy.
        for (const retry of retries) await retry();
        first.db.close();
        second.db.close();
        return { removed, copies };
    }, { ids, replay });
}

function retainedCopies(expected: Awaited<ReturnType<typeof seed>>) {
    const retained = { ...expected, missing: [], pending: [], count: 4, payloads: 4 };
    return {
        removed: [],
        copies: [{ ...retained, current: [4, 0, 255] }, { ...retained, current: [3, 0, 255] }]
    };
}

test('two offline copies retain every fork after source removal, browser restart and duplicate replay',
    async ({ playwright, browserName }, info) => {
        const session = persistentSession(playwright[browserName], info);
        const expected = await session(page => seed(page, false));
        const ids = expected.history.map(version => version.revision.revisionId);
        const afterRemoval = await session(page => inspect(page, ids, true));
        expect(afterRemoval).toEqual(retainedCopies(expected));
        expect(await session(page => inspect(page, ids))).toEqual(afterRemoval);
    });

function completeCopies(page: Page) {
    return page.evaluate(async () => {
        const { open, vault, allow, revisionGraph, completeLocalHistory } = window.revisionTest;
        const first = await open('first'), second = await open('second');
        const results = [];
        for (const [copy, sibling] of [[first, second], [second, first]]) {
            const target = copy.stores().snapshots;
            const source = sibling.stores().snapshots;
            const { missing, pending, heads } = await revisionGraph(vault, await target.list(vault));
            // Count all attempted inserts, including duplicates that IndexedDB
            // would otherwise hide. The repair has no access to the expected IDs.
            const reads: string[] = [], writes: string[] = [];
            const result = await completeLocalHistory(vault, {
                ...target,
                putIfAbsent(snapshot, current) {
                    writes.push(snapshot.revision.revisionId);
                    return target.putIfAbsent(snapshot, current);
                }
            }, {
                list: source.list,
                read(scope, id) {
                    reads.push(id);
                    return source.read(scope, id);
                }
            }, allow);
            results.push({ before: { missing, pending, heads }, reads, writes, result });
        }
        first.db.close();
        second.db.close();
        return results;
    });
}

test('incomplete offline copies restore missing ancestors and independent branches once after source removal', { tag: '@queue-smoke' },
    async ({ playwright, browserName }, info) => {
        const session = persistentSession(playwright[browserName], info);
        const expected = await session(page => seed(page, true));
        const ids = expected.history.map(version => version.revision.revisionId);
        const [root, left, right, tip] = ids;
        const complete = { heads: expected.heads, pending: [], missing: [] };
        const [first, second] = await session(completeCopies);
        expect(first.before).toEqual({ missing: [left], pending: [tip], heads: [] });
        expect([...first.result.copied].sort()).toEqual([root, left, right].sort());
        expect([...first.writes].sort()).toEqual([root, left, right].sort());
        expect(first.reads).toEqual(first.writes);
        for (const child of [left, right]) {
            expect(first.writes.indexOf(root)).toBeLessThan(first.writes.indexOf(child));
        }
        expect(first.result).toMatchObject(complete);
        expect(second).toEqual({
            before: { missing: [], pending: [], heads: [left, right].sort() },
            reads: [tip], writes: [tip], result: { ...complete, copied: [tip] }
        });

        // Read back every byte after another browser restart, before any retry.
        await session(async page => {
            expect(await inspect(page, ids)).toEqual(retainedCopies(expected));
            const unchanged = { before: complete, reads: [], writes: [], result: { ...complete, copied: [] } };
            expect(await completeCopies(page)).toEqual([unchanged, unchanged]);
            expect(await inspect(page, ids)).toEqual(retainedCopies(expected));
        });
    });

test('an indexed but missing local head payload cannot pass an empty repair after restart',
    async ({ playwright, browserName }, info) => {
        const session = persistentSession(playwright[browserName], info);
        const expected = await session(async page => {
            const { history } = await seed(page, false);
            const tip = history[3];
            const task = await page.evaluate(async ({ revisionId, contentHash }) => {
                const { open, file, vault, fileRecords, allow, signer, nonce } = window.revisionTest;
                const target = await open('first');
                const records = fileRecords(file, 'revisions', vault);
                const row = { peer: (await signer()).publicKey, vaultId: vault, grantId: nonce(), revisionId, entryId: nonce() };
                await target.authorizeStorage([row]);
                await target.stores().queue.insert(row, allow);
                // Keep both indexes, the primary file and the pending task intact.
                await target.edit(store => {
                    store.put(revisionId, records.key('local-head'));
                    store.delete(records.key('payload', contentHash));
                });
                target.db.close();
                return row;
            }, tip.revision);
            return { task, tip };
        });

        const result = await session(page => page.evaluate(async () => {
            const { open, vault, completeLocalHistory, failure, allow } = window.revisionTest;
            const first = await open('first'), second = await open('second');
            const target = first.stores().snapshots, source = second.stores().snapshots;
            const writes: string[] = [], sourceReads: string[] = [];
            const error = await failure(completeLocalHistory(vault, {
                ...target,
                putIfAbsent(snapshot, current) {
                    writes.push(snapshot.revision.revisionId);
                    return target.putIfAbsent(snapshot, current);
                }
            }, {
                list: source.list,
                read(scope, id) {
                    sourceReads.push(id);
                    return source.read(scope, id);
                }
            }, allow));
            first.db.close();
            second.db.close();
            return { error, writes, sourceReads };
        }));
        expect(result).toEqual({ error: 'missing revision payload', writes: [], sourceReads: [] });

        const retained = await session(page => page.evaluate(async ({ task, tip }) => {
            const { open, file, vault, fileRecords } = window.revisionTest;
            const target = await open('first');
            const records = fileRecords(file, 'revisions', vault);
            const [primary] = await target.values(IDBKeyRange.only(file));
            if (!(primary instanceof ArrayBuffer)) throw Error('missing local file');
            const head = await target.values(IDBKeyRange.only(records.key('local-head')));
            const metadata = await target.values(IDBKeyRange.only(records.key('metadata', tip.revision.revisionId)));
            const payload = await target.values(IDBKeyRange.only(records.key('payload', tip.revision.contentHash)));
            const queued = await target.stores().queue.list(vault, task.peer);
            target.db.close();
            return { primary: [...new Uint8Array(primary)], head, metadata, payload, queued };
        }, expected));
        expect(retained).toEqual({
            primary: expected.tip.bytes, head: [expected.tip.revision.revisionId], metadata: [expected.tip.revision],
            payload: [], queued: [expected.task]
        });
    });

test('a cancelled repair retains its committed ancestor and skips it after a browser restart',
    async ({ playwright, browserName }, info) => {
        const session = persistentSession(playwright[browserName], info);
        const expected = await session(async page => {
            const partial = await seed(page, true);
            const interrupted = await page.evaluate(async () => {
                const { open, vault, file, allow, completeBrowserHistory, failure } = window.revisionTest;
                const first = await open('first'), second = await open('second');
                const source = second.stores().snapshots;
                const stop = new AbortController();
                const reads: string[] = [];
                try {
                    const error = await failure(completeBrowserHistory(first.db, file, vault, {
                        list: source.list,
                        async read(scope, id) {
                            // The next payload is requested only after the parent
                            // commits and is read back. Interrupt before copying it.
                            if (reads.length) {
                                stop.abort();
                                return;
                            }
                            reads.push(id);
                            return source.read(scope, id);
                        }
                    }, stop.signal, allow));
                    return { error, reads };
                } finally {
                    first.db.close();
                    second.db.close();
                }
            });
            expect(interrupted).toEqual({ error: 'AbortError', reads: [partial.history[0].revision.revisionId] });
            return partial;
        });
        const ids = expected.history.map(version => version.revision.revisionId);
        const [root, left, right, tip] = ids;
        const [first, second] = await session(completeCopies);
        expect(first.before).toEqual({ heads: [root], missing: [left], pending: [tip] });
        expect([...first.writes].sort()).toEqual([left, right].sort());
        expect(first.reads).toEqual(first.writes);
        expect(second.reads).toEqual([tip]);
        expect(second.writes).toEqual([tip]);
        expect(await session(page => inspect(page, ids))).toEqual(retainedCopies(expected));
    });
