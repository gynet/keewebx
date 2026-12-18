import { expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import type { CatalogIndex } from '../../shared/mesh/src/network-catalog-index';
import {
    checkSaved, editEntry, historyRows, offlineEditor, openSyncPanel, reopen, stopControls, type EditorStorage
} from '../core/queue-editor';
import { completeFrom, showBranches, verifyCopy, type Saved } from '../core/queue-forks';
import { checkpoint, resumeEditor, resumeStorage, test } from '../core/queue-restart';
import { loadStorage } from '../core/revision-fixture';
import type { catalogFixture } from './catalog-fixture';

declare global {
    interface Window {
        catalogFixture: typeof catalogFixture;
        readPairSnapshot?: (id: string) => Promise<Pick<Saved, 'revision' | 'history'>>;
    }
}

// Only the index crosses eagerly. Open the source browser's on-disk store for
// each requested payload so an unnecessary transfer is observable on retry.
async function connectHistory(source: EditorStorage, destination: EditorStorage) {
    expect(source.target.vaultId).toBe(destination.target.vaultId);
    await destination.other.exposeFunction('readPairSnapshot', (revisionId: string) =>
        source.other.evaluate(async ({ target: { id, vaultId }, revisionId }) => {
            const cache = await window.revisionTest.open('FilesCache');
            try {
                const copy = await cache.stores(id, vaultId).snapshots.read(vaultId, revisionId);
                if (!copy) throw Error('missing source version');
                return { revision: copy.revision, history: [...new Uint8Array(copy.bytes)] };
            } finally { cache.db.close(); }
        }, { target: source.target, revisionId }));

    return async function complete() {
        const index = await source.other.evaluate(async ({ id, vaultId }) => {
            const cache = await window.revisionTest.open('FilesCache');
            try {
                return await cache.stores(id, vaultId).snapshots.list(vaultId);
            } finally { cache.db.close(); }
        }, source.target);
        return destination.other.evaluate(async ({ index, target: { id, vaultId } }) => {
            const { open, completeBrowserHistory, allow } = window.revisionTest;
            const read = window.readPairSnapshot;
            if (!read) throw Error('missing history source');
            const cache = await open('FilesCache');
            const reads: string[] = [];
            try {
                const result = await completeBrowserHistory(cache.db, id, vaultId, {
                    async list() { return index; },
                    async read(_, requested) {
                        reads.push(requested);
                        const { revision, history } = await read(requested);
                        return { revision, bytes: Uint8Array.from(history).buffer };
                    }
                }, new AbortController().signal, allow);
                return { ...result, reads };
            } finally { cache.db.close(); }
        }, { index, target: destination.target });
    };
}

// An imported current file has no local edit head. Check its bytes independently
// of its snapshot index, including the case where the only version is pending.
async function expectReplica(replica: EditorStorage, child: Saved, history: Saved[]) {
    const data = await replica.other.evaluate(async ({ target: { id, vaultId }, ids }) => {
        const cache = await window.revisionTest.open('FilesCache');
        try {
            const [primary] = await cache.values(IDBKeyRange.only(id));
            if (!(primary instanceof ArrayBuffer)) throw Error('missing imported file');
            const { snapshots } = cache.stores(id, vaultId);
            const copies = [];
            for (const revisionId of ids) {
                const row = await snapshots.read(vaultId, revisionId);
                if (!row) throw Error('missing imported version');
                copies.push({ revision: row.revision, history: [...new Uint8Array(row.bytes)] });
            }
            return { primary: [...new Uint8Array(primary)], copies };
        } finally { cache.db.close(); }
    }, { target: replica.target, ids: history.map(row => row.id) });
    expect(data.primary).toEqual(child.primary);
    expect(data.copies).toEqual(history.map(({ revision, history }) => ({ revision, history })));
    expect(await historyRows(replica)).toEqual({ queued: 0, receipts: 0, snapshots: history.length });
}

for (const partial of [false, true]) {
    const initial = partial ? 'a missing parent' : 'an empty index';
    test('two profiles recover ' + initial + ' without rereading payloads after restart', async ({ runPair }) => {
        test.setTimeout(150_000);
        const saved = await runPair(async (page, peer) => {
            const source = await offlineEditor(page);
            await reopen(page, source.password, 'Travel');
            await editEntry(page, 'Travel', 'Parent');
            await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
            const parent = await checkSaved(source, 'Parent', 1);
            await editEntry(page, 'Parent', 'Child');
            await expect(page.getByText('Queued uploads · 2', { exact: true }).first()).toBeVisible();
            const child = await checkSaved(source, 'Child', 2);
            expect(child.parents).toEqual([parent.id]);
            const replica = await offlineEditor(peer, { initial: { title: 'Child', bytes: child.primary } });
            if (partial) {
                expect(await completeFrom(replica, [child])).toEqual({
                    copied: [child.id], reads: [child.id], pending: [child.id], missing: [parent.id], heads: []
                });
            }
            await expectReplica(replica, child, partial ? [child] : []);
            return { source: checkpoint(source), replica: checkpoint(replica), parent, child };
        });

        const { parent, child } = saved;
        const all = [parent, child];
        const existing = partial ? [child] : [];
        const required = partial ? [parent.id] : [parent.id, child.id];
        for (const retry of [false, true]) {
            await runPair(async (page, peer) => {
                const source = await resumeStorage(page, saved.source);
                const replica = await resumeStorage(peer, saved.replica);
                await verifyCopy(source, child, all, all);
                await expectReplica(replica, child, retry ? all : existing);
                await resumeEditor(peer, replica, 'Child');
                const panel = stopControls(peer).panel;
                if (partial && !retry) {
                    await openSyncPanel(peer);
                    await panel.locator('summary').filter({ hasText: 'Local version history' }).click();
                    await expect(panel).toContainText('Complete branches · 0');
                    await expect(panel).toContainText('Versions waiting for ancestors · 1');
                }
                const complete = await connectHistory(source, replica);
                const missing = retry ? [] : required;
                const unchanged = { heads: [child.id], pending: [], missing: [], reads: [], copied: [] };
                expect(await complete()).toEqual({ ...unchanged, reads: missing, copied: missing });
                if (!partial || retry) await showBranches(peer, 1);
                else {
                    await expect(panel).toContainText('Complete branches · 1');
                    await expect(panel).toContainText('Versions waiting for ancestors · 0');
                }
                await expect(panel).toContainText('Saved versions · 2');
                expect(await complete()).toEqual(unchanged);
                await expectReplica(replica, child, all);
                await verifyCopy(source, child, all, all);
            });
        }
    });
}

function catalogRows(start: number, length: number): CatalogIndex {
    const owner = '04' + '0'.repeat(128) + '/';
    return Array.from({ length }, (_, offset) => {
        const id = (start + offset).toString(16).padStart(64, '0');
        return [owner + id, id] as const;
    });
}

async function openCatalog(page: Page, bundle: string, seed?: CatalogIndex) {
    await loadStorage(page);
    await page.addScriptTag({ content: bundle });
    return page.evaluate(rows => window.catalogFixture.read(rows), seed);
}

for (const size of [1024, 1025]) {
    test('a ' + size + '-row catalog union preserves both indexes after restart', async ({ runPair }) => {
        test.setTimeout(90_000);
        const bundle = execFileSync('bun', ['build', resolve(__dirname, 'catalog-fixture.ts'),
            '--target=browser', '--format=iife'], { encoding: 'utf8' });
        const small = catalogRows(0, 3);
        const large = catalogRows(2, size - 2);
        const keys = (rows: CatalogIndex) => rows.map(([key]) => key);
        expect(new Set([...keys(small), ...keys(large)]).size).toBe(size);
        for (const restart of [false, true]) {
            await runPair(async (page, peer) => {
                const [left, right] = await Promise.all([
                    openCatalog(page, bundle, restart ? undefined : small),
                    openCatalog(peer, bundle, restart ? undefined : large)
                ]);
                expect(left.rows).toEqual(small);
                expect(right.rows).toEqual(large);
                if (size === 1025) {
                    for (const [tab, remote] of [[page, right], [peer, left]] as const) {
                        const error = await tab.evaluate(index =>
                            window.revisionTest.failure(window.catalogFixture.compare(index)), remote);
                        expect(error).toBe('network catalog full');
                    }
                } else {
                    const forward = await page.evaluate(index => window.catalogFixture.compare(index), right);
                    const reverse = await peer.evaluate(index => window.catalogFixture.compare(index), left);
                    expect(forward.send).toEqual(keys(small.slice(0, 2)));
                    expect(forward.receive).toEqual(keys(large.slice(1)));
                    expect(reverse).toEqual({ send: forward.receive, receive: forward.send, digest: forward.digest });
                }
                expect(await page.evaluate(() => window.catalogFixture.read())).toEqual(left);
                expect(await peer.evaluate(() => window.catalogFixture.read())).toEqual(right);
            });
        }
    });
}
