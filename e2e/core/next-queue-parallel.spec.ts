import { expect, test, type Page } from '@playwright/test';
import { checkSaved, editEntry, reopen, stopControls, type OfflineEditor } from './queue-editor';
import { completeFrom, forkEditors, mergeDialog, reviewBranches, showBranches, thirdBranch, verifyCopy } from './queue-forks';

test.use({ serviceWorkers: 'block' });

async function independentMerges(page: Page, peer: Page, peerTitle: 'First branch' | 'Second branch') {
    const { first, second, base, left, right, all } = await forkEditors(page, peer);
    const [here, there] = await Promise.all([reviewBranches(page), reviewBranches(peer)]);
    if (peerTitle === 'First branch') await there.dialog.getByRole('radio').nth(1).check();
    await Promise.all([here.save.click(), there.save.click()]);
    await Promise.all([expect(here.dialog).toHaveCount(0), expect(there.dialog).toHaveCount(0)]);
    const [local, other] = await Promise.all([
        checkSaved(first, 'First branch', 4), checkSaved(second, peerTitle, 4)
    ]);
    expect(local.parents).toEqual([left.id, right.id].sort());
    expect(other.parents).toEqual(local.parents);
    expect(other.id).not.toBe(local.id);

    const versions = [...all, local, other];
    const localTasks = [base, left, local], peerTasks = [right, other];
    for (const [editor, incoming] of [[first, other], [second, local]] as const) {
        expect(await completeFrom(editor, [...all, incoming])).toEqual({
            heads: [local.id, other.id].sort(), missing: [], pending: [], copied: [incoming.id], reads: [incoming.id]
        });
    }
    await Promise.all([reopen(page, first.password, 'First branch'), reopen(peer, second.password, peerTitle)]);
    await Promise.all([showBranches(page, 2), showBranches(peer, 2)]);
    async function unchanged() {
        await verifyCopy(first, local, versions, localTasks);
        await verifyCopy(second, other, versions, peerTasks);
        for (const [tab, editor] of [[page, first], [peer, second]] as const) {
            await expect(editor.enabled).toBeChecked();
            await expect(stopControls(tab).stop).toBeEnabled();
        }
    }
    await unchanged();
    return { first, second, base, local, other, versions, localTasks, peerTasks, unchanged };
}

const nextEditNotice = 'Both merge results will be included in the next saved version.';

async function compareResults(page: Page, editor: OfflineEditor, action: 'cancel' | 'confirm' | 'different') {
    // Comparing or recording a choice must not even rewrite identical primary bytes.
    const observer = await page.evaluateHandle(id => {
        const put = IDBObjectStore.prototype.put;
        let writes = 0;
        IDBObjectStore.prototype.put = function (...args: Parameters<IDBObjectStore['put']>) {
            if (this.name === 'files' && args[1] === id) writes++;
            return put.apply(this, args);
        };
        return () => { IDBObjectStore.prototype.put = put; return writes; };
    }, editor.target.id);
    let writes: number;
    try {
        await stopControls(page).panel.getByRole('button', { name: 'Compare merge results', exact: true }).click();
        const dialog = page.getByRole('dialog');
        const confirm = dialog.getByRole('button', { name: 'Use both for the next edit', exact: true });
        if (action === 'different') {
            await expect(dialog).toContainText('These merge results differ. Both copies are kept for manual review.');
            await expect(dialog.getByRole('button')).toHaveCount(1);
        } else {
            await expect(confirm).toBeEnabled();
        }
        const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
        await (action === 'confirm' ? confirm : cancel).click();
        await expect(dialog).toHaveCount(0);
    } finally {
        writes = await observer.evaluate(restore => restore());
        await observer.dispose();
    }
    expect(writes).toBe(0);
}

test('matching independent merges become parents only on the next edit and the peer adopts it directly',
    async ({ page, browser, baseURL }) => {
        test.slow();
        const profile = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        try {
            const peer = await profile.newPage();
            const { first, second, local, other, versions, localTasks, peerTasks, unchanged } =
                await independentMerges(page, peer, 'First branch');
            const { panel } = stopControls(page);
            await compareResults(page, first, 'cancel');
            await unchanged();
            await expect(panel).not.toContainText(nextEditNotice);
            await compareResults(page, first, 'confirm');
            await unchanged();
            await reopen(page, first.password, 'First branch');
            await showBranches(page, 2);
            await expect(panel).toContainText(nextEditNotice);
            await unchanged();

            await page.getByRole('button', { name: 'Back to vault', exact: true }).click();
            await editEntry(page, 'First branch', 'After both merges');
            await expect(page.getByText('Queued uploads · 4', { exact: true }).first()).toBeVisible();
            const next = await checkSaved(first, 'After both merges', 6);
            expect(next.parents).toEqual([local.id, other.id].sort());
            const history = [...versions, next];
            await verifyCopy(first, next, history, [...localTasks, next]);
            expect(await completeFrom(second, history)).toEqual({
                heads: [next.id], missing: [], pending: [], copied: [next.id], reads: [next.id]
            });
            await verifyCopy(second, other, history, peerTasks);
            await stopControls(peer).panel.getByRole('button', { name: 'Use newer version', exact: true }).click();
            const dialog = peer.getByRole('dialog');
            await dialog.getByRole('button', { name: 'Use this version', exact: true }).click();
            await expect(dialog).toHaveCount(0);
            await verifyCopy(second, next, history, peerTasks);
            await reopen(peer, second.password, 'After both merges');
        } finally { await profile.close(); }
    });

test('stopping a vault before or after confirming matching merges keeps both parents on the next local edit',
    async ({ page, browser, baseURL }) => {
        test.slow();
        const profile = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        try {
            const peer = await profile.newPage();
            const { first, second, local, other, versions } = await independentMerges(page, peer, 'First branch');
            const parents = [local.id, other.id].sort();
            const editors = [
                [page, first, local, 'Stopped after confirmation'],
                [peer, second, other, 'Stopped before confirmation']
            ] as const;

            await compareResults(page, first, 'confirm');
            await expect(stopControls(page).panel).toContainText(nextEditNotice);
            for (const [tab, editor, current] of editors) {
                const { panel, stopSync } = stopControls(tab);
                await stopSync(true);
                await expect(panel).toContainText('Browser storage · Mesh off');
                await verifyCopy(editor, current, versions, []);
            }
            await compareResults(peer, second, 'confirm');

            for (const [tab, editor, current, title] of editors) {
                const { panel, stop } = stopControls(tab);
                await expect(panel).toContainText(nextEditNotice);
                await reopen(tab, editor.password, 'First branch');
                await showBranches(tab, 2);
                await expect(panel).toContainText(nextEditNotice);
                await verifyCopy(editor, current, versions, []);

                await tab.getByRole('button', { name: 'Back to vault', exact: true }).click();
                await editEntry(tab, 'First branch', title);
                await expect(tab.locator('#sync-state')).toHaveText('Saved in browser');
                const next = await checkSaved(editor, title, 6);
                expect(next.parents).toEqual(parents);
                expect(next.tasks).toEqual([]);
                await reopen(tab, editor.password, title);
                await showBranches(tab, 1);
                await expect(panel).toContainText('Browser storage · Mesh off');
                await expect(panel).not.toContainText(nextEditNotice);
                await expect(panel).not.toContainText('Queued uploads');
                await expect(stop).toHaveCount(0);
                await verifyCopy(editor, next, [...versions, next], []);
            }
        } finally { await profile.close(); }
    });

test('reviewing a late third branch includes both previously confirmed results in one saved version',
    async ({ page, browser, baseURL }) => {
        test.slow();
        const profile = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        const extra = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        try {
            const { first, second, base, local, other, versions, localTasks, peerTasks } =
                await independentMerges(page, await profile.newPage(), 'First branch');
            await compareResults(page, first, 'confirm');
            const { third, incoming } = await thirdBranch(await extra.newPage(), base);
            const parents = [local.id, other.id, incoming.id].sort();
            expect(await completeFrom(first, [base, incoming])).toEqual({
                heads: parents, pending: [], missing: [], copied: [incoming.id], reads: [incoming.id]
            });
            await reopen(page, first.password, 'First branch');
            await showBranches(page, 3);
            const { panel } = stopControls(page);
            await expect(panel).toContainText(nextEditNotice);
            await expect(panel.getByRole('button', { name: /^Review branch / })).toHaveCount(1);
            const { dialog, save } = await mergeDialog(page, `Review branch ${incoming.id.slice(0, 12)}`);
            await dialog.getByRole('radio', { name: 'Third branch' }).check();
            await save.click();
            await expect(dialog).toHaveCount(0);
            await expect(panel).toContainText('Complete branches · 1');
            await expect(panel).toContainText('Queued uploads · 4');
            await expect(panel).not.toContainText(nextEditNotice);
            const merged = await checkSaved(first, 'Third branch', 7);
            expect(merged.parents).toEqual(parents);
            const final = [...versions, incoming, merged];
            await verifyCopy(first, merged, final, [...localTasks, merged]);
            const complete = { heads: [merged.id], missing: [], pending: [] };
            const missing = [incoming.id, merged.id];
            expect(await completeFrom(second, final)).toEqual({ ...complete, copied: missing, reads: missing });
            expect(await completeFrom(second, final)).toEqual({ ...complete, copied: [], reads: [] });
            await verifyCopy(second, other, final, peerTasks);
            await verifyCopy(third, incoming, [base, incoming], [incoming]);
        } finally { await Promise.all([profile.close(), extra.close()]); }
    });

test('different independent merges remain separate with only cancellation available during comparison',
    async ({ page, browser, baseURL }) => {
        test.slow();
        const profile = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        try {
            const { first, unchanged } = await independentMerges(page, await profile.newPage(), 'Second branch');
            await compareResults(page, first, 'different');
            await unchanged();
            await reopen(page, first.password, 'First branch');
            await showBranches(page, 2);
            await expect(stopControls(page).panel).not.toContainText(nextEditNotice);
            await unchanged();
        } finally { await profile.close(); }
    });

async function editAfterComparison(page: Page, editor: OfflineEditor, title: string, tasks: number) {
    await compareResults(page, editor, 'confirm');
    await expect(stopControls(page).panel).toContainText(nextEditNotice);
    await page.getByRole('button', { name: 'Back to vault', exact: true }).click();
    await editEntry(page, 'First branch', title);
    await expect(page.getByText('Queued uploads · ' + tasks, { exact: true }).first()).toBeVisible();
    const version = await checkSaved(editor, title, 6);
    await showBranches(page, 1);
    await expect(stopControls(page).panel).not.toContainText(nextEditNotice);
    return version;
}

async function concurrentEdits(page: Page, peer: Page) {
    const { first, second, local, other, versions, localTasks, peerTasks } =
        await independentMerges(page, peer, 'First branch');
    const localTitle = 'Local continuation', peerTitle = 'Peer continuation';
    const [left, right] = await Promise.all([
        editAfterComparison(page, first, localTitle, 4),
        editAfterComparison(peer, second, peerTitle, 3)
    ]);
    expect(left.parents).toEqual([local.id, other.id].sort());
    expect(right.parents).toEqual(left.parents);
    return { first, second, versions, localTasks, peerTasks, localTitle, peerTitle, left, right };
}

test('concurrent edits after matching merges can use their shared results to review a new title conflict',
    async ({ page, browser, baseURL }) => {
        test.slow();
        const profile = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        try {
            const peer = await profile.newPage();
            const { first, second, versions, localTasks, peerTasks, localTitle, peerTitle, left, right } =
                await concurrentEdits(page, peer);
            const history = [...versions, left, right];
            for (const [editor, incoming] of [[first, right], [second, left]] as const) {
                expect(await completeFrom(editor, [...versions, incoming])).toEqual({
                    heads: [left.id, right.id].sort(), missing: [], pending: [], copied: [incoming.id], reads: [incoming.id]
                });
            }
            await verifyCopy(first, left, history, [...localTasks, left]);
            await verifyCopy(second, right, history, [...peerTasks, right]);

            const { dialog, save } = await mergeDialog(page, 'Compare merge results');
            await expect(dialog.getByText('Title', { exact: true })).toBeVisible();
            await expect(dialog.getByRole('radio', { name: localTitle })).toBeVisible();
            await dialog.getByRole('radio', { name: peerTitle }).check();
            await expect(save).toBeEnabled();
            await save.click();
            await expect(dialog).toHaveCount(0);
            await expect(stopControls(page).panel).toContainText('Queued uploads · 5');
            const merged = await checkSaved(first, peerTitle, 8);
            expect(merged.parents).toEqual([left.id, right.id].sort());
            const final = [...history, merged];
            await verifyCopy(first, merged, final, [...localTasks, left, merged]);
            const complete = { heads: [merged.id], missing: [], pending: [] };
            expect(await completeFrom(second, final)).toEqual({ ...complete, copied: [merged.id], reads: [merged.id] });
            expect(await completeFrom(second, final)).toEqual({ ...complete, copied: [], reads: [] });
            await verifyCopy(second, right, final, [...peerTasks, right]);
        } finally { await profile.close(); }
    });

test('an extra edit after matching merges still lets both editors review the latest branches after reopening',
    async ({ page, browser, baseURL }) => {
        test.slow();
        const profile = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        try {
            const peer = await profile.newPage();
            const { first, second, versions, localTasks, peerTasks, localTitle, peerTitle, left, right } =
                await concurrentEdits(page, peer);
            const title = 'Second local edit';
            await page.getByRole('button', { name: 'Back to vault', exact: true }).click();
            await editEntry(page, localTitle, title);
            await expect(page.getByText('Queued uploads · 5', { exact: true }).first()).toBeVisible();
            const next = await checkSaved(first, title, 7);
            expect(next.parents).toEqual([left.id]);
            const history = [...versions, left, right, next];
            const parents = [next.id, right.id].sort();
            const fork = { heads: parents, missing: [], pending: [] };
            for (const [editor, copied] of [[first, [right.id]], [second, [left.id, next.id]]] as const) {
                expect(await completeFrom(editor, history)).toEqual({ ...fork, copied, reads: copied });
            }
            await Promise.all([reopen(page, first.password, title), reopen(peer, second.password, peerTitle)]);
            await Promise.all([showBranches(page, 2), showBranches(peer, 2)]);
            for (const tab of [page, peer]) {
                const compare = stopControls(tab).panel.getByRole('button', { name: 'Compare merge results', exact: true });
                await expect(compare).toBeVisible();
            }
            const cancelled = await mergeDialog(page, 'Compare merge results');
            await cancelled.dialog.getByRole('radio', { name: title }).check();
            await cancelled.dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
            await expect(cancelled.dialog).toHaveCount(0);
            await verifyCopy(first, next, history, [...localTasks, left, next]);
            await verifyCopy(second, right, history, [...peerTasks, right]);

            const { dialog, save } = await mergeDialog(page, 'Compare merge results');
            await dialog.getByRole('radio', { name: peerTitle }).check();
            await save.click();
            await expect(dialog).toHaveCount(0);
            await expect(stopControls(page).panel).toContainText('Queued uploads · 6');
            const merged = await checkSaved(first, peerTitle, 9);
            expect(merged.parents).toEqual(parents);
            const final = [...history, merged];
            const complete = { heads: [merged.id], missing: [], pending: [] };
            expect(await completeFrom(second, final)).toEqual({ ...complete, copied: [merged.id], reads: [merged.id] });
            expect(await completeFrom(second, final)).toEqual({ ...complete, copied: [], reads: [] });
            await verifyCopy(first, merged, final, [...localTasks, left, next, merged]);
            await verifyCopy(second, right, final, [...peerTasks, right]);
        } finally { await profile.close(); }
    });
