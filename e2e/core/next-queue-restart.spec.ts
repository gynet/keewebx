import { expect, type Page } from '@playwright/test';
import { expectRemoved, openSettings, removeFromSyncPanel, stopControls } from './queue-editor';
import { interruptRecentWrites } from './recent-fixture';
import { completeFrom, forkEditors, showBranches, verifyCopy } from './queue-forks';
import { checkpoint, pendingTasks, resumeEditor, resumeStorage, test } from './queue-restart';

test('after a cold restart only the interrupted recent list update is retried', async ({ runPair }) => {
    const retry = (page: Page) => page.getByRole('button', { name: 'Retry updating vault list', exact: true });
    const remove = (page: Page) => page.getByRole('button', { name: 'Remove Tasks.kdbx from this browser', exact: true });
    const id = await runPair(async page => {
        await openSettings(page);
        await page.reload();
        await expect(page.locator('.vault-row')).toHaveCount(1);
        const id = await page.evaluate((): string => JSON.parse(localStorage.fileInfo)[0].id);
        const attempts = await interruptRecentWrites(page, [id], 1);
        await page.locator('.vault-row-wrap').hover();
        page.once('dialog', dialog => dialog.accept());
        await remove(page).click();
        await expect(retry(page)).toBeVisible();
        expect(await attempts.jsonValue()).toEqual({ primary: [id], list: 1 });
        return id;
    });
    await runPair(async page => {
        await page.goto('/next.html');
        await expect(retry(page)).toBeVisible();
        await expect(remove(page)).toBeDisabled();
        const attempts = await interruptRecentWrites(page, [id], 0);
        await retry(page).click();
        await expect(page.locator('.vault-row')).toHaveCount(0);
        expect(await attempts.jsonValue()).toEqual({ primary: [], list: 1 });
    });
    await runPair(async page => {
        await page.goto('/next.html');
        await expect(page.locator('#open-file')).toBeVisible();
        await expect(page.locator('.vault-row')).toHaveCount(0);
        await expect(retry(page)).toHaveCount(0);
        expect(await page.evaluate(() => JSON.parse(localStorage.fileInfo))).toEqual([]);
    });
});

async function expectPendingBranch(page: Page) {
    const { panel } = stopControls(page);
    await expect(panel).toContainText('Saved versions · 3');
    await expect(panel).toContainText('Complete branches · 2');
    await expect(panel).toContainText('Queued uploads · 1');
    await expect(panel).toContainText('Storage receipts for this version · 0 of 1');
}

test('a fork survives browser process restarts, stopping one editor and removing its local copy',
    async ({ runPair }) => {
        test.setTimeout(150_000);
        const saved = await runPair(async (page, peer) => {
            const { first, second, base, left, right, all } = await forkEditors(page, peer);
            const stopped = stopControls(page);
            await stopped.stopSync(true);
            await expect(stopped.panel).toContainText('Browser storage · Mesh off');
            await verifyCopy(first, left, all, []);
            await verifyCopy(second, right, all, [right]);
            const pending = await pendingTasks(second);
            return { first: checkpoint(first), second: checkpoint(second), base, left, right, pending };
        });
        const { base, left, right } = saved;
        const all = [base, left, right];

        await runPair(async (page, peer) => {
            // Inspect both stores before either editor can restore or update a saved file.
            const first = await resumeStorage(page, saved.first);
            const second = await resumeStorage(peer, saved.second);
            await verifyCopy(first, left, all, []);
            await verifyCopy(second, right, all, [right]);
            expect(await pendingTasks(second)).toEqual(saved.pending);
            await Promise.all([
                resumeEditor(page, first, 'First branch'),
                resumeEditor(peer, second, 'Second branch')
            ]);
            await Promise.all([showBranches(page, 2), showBranches(peer, 2)]);
            const stopped = stopControls(page);
            await expect(stopped.panel).toContainText('Saved versions · 3');
            await expect(stopped.panel).toContainText('Browser storage · Mesh off');
            await expect(stopped.panel).not.toContainText('Queued uploads');
            await expect(stopped.stop).toHaveCount(0);
            await expectPendingBranch(peer);
            await removeFromSyncPanel(page);
            await expectRemoved(first);
            await verifyCopy(second, right, all, [right]);
        });

        await runPair(async (page, peer) => {
            // Never start the removed editor. Replay only after checking that the
            // surviving profile retained every snapshot without help from the test.
            await expectRemoved(await resumeStorage(page, saved.first));
            const second = await resumeStorage(peer, saved.second);
            await verifyCopy(second, right, all, [right]);
            expect(await pendingTasks(second)).toEqual(saved.pending);
            await resumeEditor(peer, second, 'Second branch');
            await showBranches(peer, 2);
            await expectPendingBranch(peer);
            expect(await completeFrom(second, [right, left, base])).toEqual({
                heads: [left.id, right.id].sort(), pending: [], missing: [], copied: [], reads: []
            });
            await verifyCopy(second, right, all, [right]);
            expect(await pendingTasks(second)).toEqual(saved.pending);
            await expectPendingBranch(peer);
        });
    });
