import { expect, type Page } from '@playwright/test';
import { buffer } from 'node:stream/consumers';
import { mockLinkPicker } from './local-file-picker';
import {
    checkSaved, editEntry, offlineEditor, openSyncPanel, reopen, stopControls, type EditorStorage, type OfflineEditor
} from './queue-editor';

export type Saved = Pick<Awaited<ReturnType<typeof checkSaved>>, 'id' | 'revision' | 'primary' | 'history'>;

// The test carries immutable snapshots between independent browser profiles.
// The application never gets a second profile's current file or queue.
export function completeFrom({ other, target }: EditorStorage, versions: Pick<Saved, 'revision' | 'history'>[]) {
    const copies = versions.map(({ revision, history }) => ({ revision, history }));
    return other.evaluate(async ({ target: { id, vaultId }, copies }) => {
        const { open, completeBrowserHistory, allow } = window.revisionTest;
        const cache = await open('FilesCache');
        const reads: string[] = [];
        try {
            const result = await completeBrowserHistory(cache.db, id, vaultId, {
                async list() { return copies.map(copy => copy.revision); },
                async read(_, requested) {
                    reads.push(requested);
                    const copy = copies.find(row => row.revision.revisionId === requested);
                    if (copy) return { revision: copy.revision, bytes: Uint8Array.from(copy.history).buffer };
                }
            }, new AbortController().signal, allow);
            return { ...result, reads };
        } finally { cache.db.close(); }
    }, { target, copies });
}

// Once the copies have exchanged branches the graph has two heads. Read
// the one committed with this editor's primary file, regardless of ordering.
export async function localVersion({ other, target }: EditorStorage): Promise<Saved> {
    const version = await other.evaluate(async ({ id, vaultId }) => {
        const { open, fileRecords } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const records = fileRecords(id, 'revisions', vaultId);
            const [head] = await cache.values(IDBKeyRange.only(records.key('local-head')));
            const [primary] = await cache.values(IDBKeyRange.only(id));
            if (typeof head !== 'string' || !(primary instanceof ArrayBuffer)) throw Error('missing local save');
            const saved = await cache.stores(id, vaultId).snapshots.read(vaultId, head);
            if (!saved) throw Error('missing local version');
            return {
                id: head, revision: saved.revision,
                primary: [...new Uint8Array(primary)], history: [...new Uint8Array(saved.bytes)]
            };
        } finally { cache.db.close(); }
    }, target);
    expect(version.primary).toEqual(version.history);
    return version;
}

export async function verifyCopy({ other, target }: EditorStorage, current: Saved, versions: Saved[], tasks: Saved[]) {
    const stored = await other.evaluate(async ({ target: { id, vaultId, peer }, ids }) => {
        const { open, fileRecords } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const { snapshots, queue } = cache.stores(id, vaultId);
            const [primary] = await cache.values(IDBKeyRange.only(id));
            if (!(primary instanceof ArrayBuffer)) throw Error('missing current file');
            const records = fileRecords(id, 'revisions', vaultId);
            const [head] = await cache.values(IDBKeyRange.only(records.key('local-head')));
            const history = [];
            for (const revisionId of ids) {
                const copy = await snapshots.read(vaultId, revisionId);
                if (!copy) throw Error('missing local version');
                history.push([...new Uint8Array(copy.bytes)]);
            }
            return {
                primary: [...new Uint8Array(primary)], head, history,
                versionCount: (await cache.keys(records.range('metadata'))).length,
                payloadCount: (await cache.keys(records.range('payload'))).length,
                taskCount: (await cache.keys(records.range('queue'))).length,
                tasks: (await queue.list(vaultId, peer)).map(row => row.revisionId).sort()
            };
        } finally { cache.db.close(); }
    }, { target, ids: versions.map(row => row.id) });
    expect(stored).toEqual({
        primary: current.primary, head: current.id, history: versions.map(row => row.history),
        versionCount: versions.length, payloadCount: new Set(versions.map(row => row.revision.contentHash)).size,
        taskCount: tasks.length, tasks: tasks.map(row => row.id).sort()
    });
    return versions.map(({ revision }, index) => ({ revision, history: stored.history[index] }));
}

export async function verifyDownload(page: Page, branch: Pick<Saved, 'id' | 'history'>, kind: 'branch' | 'pending' = 'branch') {
    const id = branch.id.slice(0, 12);
    const label = kind === 'branch' ? 'Download branch ' + id : 'Download version ' + id + ' (history incomplete)';
    const action = stopControls(page).panel.getByRole('button', { name: label });
    await expect(action).toBeEnabled();
    const [download] = await Promise.all([
        page.waitForEvent('download'),
        action.click()
    ]);
    expect(download.suggestedFilename()).toBe('Tasks-' + kind + '-' + id + '.kdbx');
    const stream = await download.createReadStream();
    if (!stream) throw Error('missing branch download');
    expect(await buffer(stream)).toEqual(Buffer.from(branch.history));
}

export async function showBranches(page: Page, count: number) {
    await openSyncPanel(page);
    const { panel } = stopControls(page);
    await panel.locator('summary').filter({ hasText: 'Local version history' }).click();
    await expect(panel).toContainText('Complete branches · ' + count);
    await expect(panel).toContainText('Versions waiting for ancestors · 0');
}

export async function openCommonVersion(page: Page, peer: Page, switchFile = false, receiver?: OfflineEditor['receiver']) {
    const first = await offlineEditor(page, { receiver });
    await reopen(page, first.password, 'Travel');
    await editEntry(page, 'Travel', 'Common version');
    await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
    const base = await checkSaved(first, 'Common version', 1);
    if (switchFile) await mockLinkPicker(peer, 'Tasks.kdbx');
    const second = await offlineEditor(peer, { receiver, initial: { title: 'Common version', bytes: base.primary } });
    expect(second.target.vaultId).toBe(first.target.vaultId);
    expect((await completeFrom(second, [base])).copied).toEqual([base.id]);
    await reopen(peer, second.password, 'Common version');
    if (switchFile) {
        // Imported history has no local head yet. Switching the save
        // destination must preserve the original version in this case too.
        const link = peer.getByRole('checkbox', { name: 'Link to local file' });
        await link.click();
        await expect(link).toBeChecked();
        await link.click();
        await expect(link).not.toBeChecked();
        expect((await checkSaved(second, 'Common version', 1)).primary).toEqual(base.primary);
    }
    return { first, second, base };
}

export async function editSeparateBranches(page: Page, peer: Page, switchFile = false) {
    const { first, second, base } = await openCommonVersion(page, peer, switchFile);
    await Promise.all([
        editEntry(page, 'Common version', 'First branch'),
        editEntry(peer, 'Common version', 'Second branch')
    ]);
    await expect(page.getByText('Queued uploads · 2', { exact: true }).first()).toBeVisible();
    await expect(peer.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
    const left = await checkSaved(first, 'First branch', 2);
    const right = await checkSaved(second, 'Second branch', 2);
    expect(left.parents).toEqual([base.id]);
    expect(right.parents).toEqual([base.id]);
    expect(left.id).not.toBe(right.id);
    await Promise.all([showBranches(page, 1), showBranches(peer, 1)]);
    return { first, second, base, left, right };
}

export async function forkEditors(page: Page, peer: Page, switchFile = false) {
    const { first, second, base, left, right } = await editSeparateBranches(page, peer, switchFile);
    const complete = { heads: [left.id, right.id].sort(), pending: [], missing: [] };
    for (const [app, incoming] of [[first, right], [second, left]] as const) {
        expect(await completeFrom(app, [incoming, base])).toEqual({
            ...complete, copied: [incoming.id], reads: [incoming.id]
        });
        expect(await completeFrom(app, [base, incoming])).toEqual({ ...complete, copied: [], reads: [] });
    }
    for (const tab of [page, peer]) {
        const { panel } = stopControls(tab);
        await expect(panel).toContainText('Saved versions · 3');
        await expect(panel).toContainText('Complete branches · 2');
    }
    const all = [base, left, right];
    await verifyCopy(first, left, all, [base, left]);
    await verifyCopy(second, right, all, [right]);
    return { first, second, base, left, right, all };
}

export async function thirdBranch(tab: Page, base: Saved) {
    const third = await offlineEditor(tab, { initial: { title: 'Common version', bytes: base.primary } });
    expect((await completeFrom(third, [base])).copied).toEqual([base.id]);
    await reopen(tab, third.password, 'Common version');
    await editEntry(tab, 'Common version', 'Third branch');
    await expect(tab.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
    const incoming = await checkSaved(third, 'Third branch', 2);
    expect(incoming.parents).toEqual([base.id]);
    return { third, incoming };
}

export async function mergeDialog(page: Page, action: 'Review branches' | 'Compare merge results' | `Review branch ${string}`) {
    const { panel } = stopControls(page);
    await panel.getByRole('button', { name: action, exact: true }).click();
    const dialog = page.getByRole('dialog');
    const save = dialog.getByRole('button', { name: 'Save merged version', exact: true });
    await expect(dialog.getByRole('radio')).toHaveCount(2);
    await expect(dialog.getByRole('radio', { checked: true })).toHaveCount(0);
    await expect(save).toBeDisabled();
    return { dialog, save };
}

export async function reviewBranches(page: Page) {
    const { dialog, save } = await mergeDialog(page, 'Review branches');
    await dialog.getByRole('radio').first().check();
    await expect(save).toBeEnabled();
    return { dialog, save };
}
