import { expect, test, type Page } from '@playwright/test';
import { connectDelivery } from './queue-delivery';
import {
    checkSaved, editEntry, expectRemoved, historyRows, offlineEditor, openSyncPanel, removeFromSyncPanel, reopen, stopControls
} from './queue-editor';

// Let the storage tab load its fixture on the editor's origin.
test.use({ serviceWorkers: 'block' });

async function pendingEdit(page: Page) {
    const app = await offlineEditor(page);
    await reopen(page, app.password, 'Travel');
    await editEntry(page, 'Travel', 'In progress');
    await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
    const saved = await checkSaved(app, 'In progress', 1);
    expect(saved.tasks).toEqual([saved.id]);
    return { app, saved };
}

const cases = [
    { step: 'lookup', result: 'initial lookup', replies: ['lookup'], lookups: 1, writes: 0 },
    { step: 'write', result: 'first write', replies: ['lookup', 'write'], lookups: 1, writes: 1 },
    { step: 'stored', result: 'retry lookup', replies: ['lookup', 'write', 'stored'], lookups: 2, writes: 1 }
] as const;

for (const { step, result: operation, replies: expected, lookups, writes } of cases) {
    for (const action of ['stop', 'remove'] as const) {
        test(`a late ${operation} reply cannot restore a task or receipt after ${action}`, async ({ page }) => {
            const { app, saved } = await pendingEdit(page);
            await openSyncPanel(page);
            const { panel, stop, stopSync } = stopControls(page);
            await expect(stop).toBeEnabled();
            const replies: string[] = [];
            // The fixture holds the result until the separate editor has
            // committed the requested action. No timer controls the ordering.
            const { attempt, replay, readCopy, stats } = await connectDelivery(app, async stage => {
                if (stage === step && action === 'remove') {
                    await removeFromSyncPanel(page);
                    await expectRemoved(app);
                } else if (stage === step) {
                    await stopSync(true);
                    await expect(stop).toHaveCount(0);
                    await expect(panel).toContainText('Browser storage · Mesh off');
                }
                replies.push(stage);
            });
            if (step === 'stored') {
                // Lose the first reply after commit. On retry, only the
                // lookup of the existing copy should be needed.
                expect(await replay(saved.id, true)).toEqual({
                    confirmed: false, proof: false, queued: 1, writes: 1,
                    heads: [saved.id], missing: [], bytes: saved.primary
                });
            }
            const result = attempt(saved.id);
            if (action === 'remove') await expect(result).rejects.toThrow('file no longer stored');
            else if (step === 'lookup') await expect(result).rejects.toThrow('inactive upload');
            else expect(await result).toEqual({ confirmed: false });

            expect(replies).toEqual(expected);
            expect(stats).toEqual({ lookups, payloads: writes, writes });
            const destination = {
                heads: writes ? [saved.id] : [], missing: [], bytes: writes ? saved.primary : undefined
            };
            expect(await readCopy(saved.id)).toEqual(destination);
            if (action === 'remove') {
                await expectRemoved(app);
                await page.reload();
                await expect(page.locator('#open-file')).toBeVisible();
                await expect(page.locator('.vault-row')).toHaveCount(0);
                await expectRemoved(app);
            } else {
                const retained = { queued: 0, receipts: 0, snapshots: 1 };
                expect(await historyRows(app)).toEqual(retained);
                await reopen(page, app.password, 'In progress');
                expect(await checkSaved(app, 'In progress', 1)).toEqual({ ...saved, tasks: [] });
                expect(await historyRows(app)).toEqual(retained);
                await openSyncPanel(page);
                await expect(panel).toContainText('Browser storage · Mesh off');
                await expect(panel).not.toContainText('Storage receipts');
            }
            expect(await readCopy(saved.id)).toEqual(destination);
        });
    }
}

test('saving during a pending reply leaves only the new edit waiting across reload', async ({ page }) => {
    const { app, saved } = await pendingEdit(page);
    const { replay, readCopy, stats } = await connectDelivery(app, async stage => {
        if (stage !== 'write') return;
        await editEntry(page, 'In progress', 'Still waiting');
        await expect(page.getByText('Queued uploads · 2', { exact: true }).first()).toBeVisible();
    });
    expect(await replay(saved.id)).toEqual({
        confirmed: true, proof: true, queued: 1, writes: 1,
        heads: [saved.id], missing: [], bytes: saved.primary
    });
    expect(stats).toEqual({ lookups: 1, payloads: 1, writes: 1 });
    await reopen(page, app.password, 'Still waiting');
    const latest = await checkSaved(app, 'Still waiting', 2);
    expect(latest.parents).toEqual([saved.id]);
    expect(latest.tasks).toEqual([latest.id]);
    await openSyncPanel(page);
    const { panel } = stopControls(page);
    await expect(panel).toContainText('Queued uploads · 1');
    await expect(panel).toContainText('Storage receipts for this version · 0 of 1');
    expect(await readCopy(saved.id)).toEqual({ heads: [saved.id], missing: [], bytes: saved.primary });
});
