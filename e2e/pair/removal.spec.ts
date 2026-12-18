import { expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import * as kdbx from '../../core/db/lib';
import { editEntry, expectRemoved, openSyncPanel, removeFromSyncPanel, simulateOffline, stopControls } from '../core/queue-editor';
import { openCommonVersion, showBranches, verifyCopy } from '../core/queue-forks';
import { checkpoint, pendingTasks, resumeEditor, resumeStorage, test } from '../core/queue-restart';
import { interruptRecentWrites } from '../core/recent-fixture';
import { activateVaultUtility } from '../core/vault-utilities';

// Only the recent-list write fails. The browser has already removed the
// primary file and its queue, so retrying must never repeat that deletion.
async function removeWithInterruptedList(page: Page, id: string) {
    await activateVaultUtility(page, 'Lock');
    await expect(page.locator('#password')).toBeVisible();
    const calls = await interruptRecentWrites(page, [id], 1);
    await page.locator('.vault-row-wrap').hover();
    page.once('dialog', dialog => dialog.accept());
    const remove = page.getByRole('button', { name: 'Remove Tasks.kdbx from this browser', exact: true });
    await remove.click();
    const retry = page.getByRole('button', { name: 'Retry updating vault list', exact: true });
    await expect(retry).toBeVisible();
    expect(await calls.jsonValue()).toEqual({ primary: [id], list: 1 });
    await page.getByRole('button', { name: 'Deselect', exact: true }).click();
    await page.locator('.vault-row').click();
    await expect(remove).toBeDisabled();
    await retry.click();
    await expect(page.locator('.vault-row')).toHaveCount(0);
    expect(await calls.jsonValue()).toEqual({ primary: [id], list: 2 });
}

for (const interrupted of [false, true]) {
    const scenario = interrupted ? 'removal after a recent-list retry' : 'local removal';
    test(`${scenario} leaves the peer and an independent downloaded file intact after both restart`,
        async ({ runPair }, info) => {
            test.setTimeout(150_000);
            const file = info.outputPath('independent.kdbx');
            const saved = await runPair(async (page, peer) => {
                const { first, second, base } = await openCommonVersion(page, peer);
                const pending = await pendingTasks(first);
                await showBranches(page, 1);
                const branch = stopControls(page).panel.getByRole('button', {
                    name: 'Download branch ' + base.id.slice(0, 12)
                });
                await expect(branch).toBeEnabled();
                const [download] = await Promise.all([page.waitForEvent('download'), branch.click()]);
                await download.saveAs(file);
                expect(await readFile(file)).toEqual(Buffer.from(base.primary));

                await editEntry(peer, 'Common version', 'Discard this copy');
                await expect.poll(() => pendingTasks(second)).toHaveLength(1);
                if (interrupted) await removeWithInterruptedList(peer, second.target.id);
                else {
                    await openSyncPanel(peer);
                    await removeFromSyncPanel(peer);
                }
                await expectRemoved(second);
                await verifyCopy(first, base, [base], [base]);
                return { first: checkpoint(first), second: checkpoint(second), base, pending };
            });

            await runPair(async (page, peer) => {
                const first = await resumeStorage(page, saved.first);
                const second = await resumeStorage(peer, saved.second);
                await expectRemoved(second);
                await simulateOffline(peer);
                await peer.goto('/next.html');
                await expect(peer.locator('#open-file')).toBeVisible();
                await expect(peer.locator('.vault-row')).toHaveCount(0);
                await expectRemoved(second);

                await resumeEditor(page, first, 'Common version');
                await verifyCopy(first, saved.base, [saved.base], [saved.base]);
                expect(await pendingTasks(first)).toEqual(saved.pending);
                const bytes = await readFile(file);
                expect(bytes).toEqual(Buffer.from(saved.base.primary));
                const db = await kdbx.Kdbx.load(Uint8Array.from(bytes).buffer,
                    new kdbx.Credentials(kdbx.ProtectedValue.fromString(first.password)));
                expect(db.getDefaultGroup().entries[0].fields.get('Title')).toBe('Common version');
            });
        });
}
