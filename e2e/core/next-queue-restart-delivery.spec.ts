import { expect, type Page } from '@playwright/test';
import { connectDelivery } from './queue-delivery';
import {
    checkSaved, editEntry, historyRows, offlineEditor, openSyncPanel, reopen, stopControls, testReceiver
} from './queue-editor';
import { completeFrom, verifyCopy, verifyDownload } from './queue-forks';
import { checkpoint, pendingTasks, resumeEditor, resumeStorage, test } from './queue-restart';
import { loadStorage } from './revision-fixture';

async function expectProgress(page: Page, queued: number, confirmed: boolean) {
    const { panel } = stopControls(page);
    await expect(panel).toContainText('Queued uploads · ' + queued);
    await expect(panel).toContainText('Storage receipts for this version · ' + (confirmed ? 1 : 0) + ' of 1');
}

test('retry after process restart confirms a stored parent without resending it or clearing the latest edit',
    async ({ runPair, page: storagePage }) => {
        test.setTimeout(150_000);
        // Only the synthetic destination stays open between editor processes.
        await loadStorage(storagePage);
        const receiver = await testReceiver(storagePage);
        const saved = await runPair(async (page, peer) => {
            const first = await offlineEditor(page, { receiver });
            await reopen(page, first.password, 'Travel');
            await editEntry(page, 'Travel', 'Parent');
            await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
            const parent = await checkSaved(first, 'Parent', 1);
            const { replay, stats } = await connectDelivery(first);
            expect(await replay(parent.id, true)).toEqual({
                confirmed: false, proof: false, queued: 1, writes: 1,
                heads: [parent.id], missing: [], bytes: parent.primary
            });
            await editEntry(page, 'Parent', 'Child');
            await expect(page.getByText('Queued uploads · 2', { exact: true }).first()).toBeVisible();
            const child = await checkSaved(first, 'Child', 2);
            expect(child.parents).toEqual([parent.id]);
            expect(await replay(child.id)).toEqual({
                confirmed: true, proof: true, queued: 1, writes: 1,
                heads: [child.id], missing: [], bytes: child.primary
            });
            expect(stats).toEqual({ lookups: 2, payloads: 2, writes: 2 });
            await openSyncPanel(page);
            await expectProgress(page, 1, true);
            const pending = await pendingTasks(first);
            expect(pending.map(task => task.revisionId)).toEqual([parent.id]);

            // This independent editor receives only a snapshot. It is separate
            // from the local test store that confirmed the child's receipt.
            const second = await offlineEditor(peer, { initial: { title: 'Child', bytes: child.primary } });
            expect(second.target.vaultId).toBe(first.target.vaultId);
            const gap = { heads: [], missing: [parent.id], pending: [child.id] };
            expect(await completeFrom(second, [child])).toEqual({ ...gap, copied: [child.id], reads: [child.id] });
            return { first: checkpoint(first), second: checkpoint(second), parent, child, pending, gap };
        });
        const { parent, child } = saved;
        const complete = { heads: [child.id], pending: [], missing: [] };
        const { latest, pending } = await runPair(async (page, peer) => {
            const first = await resumeStorage(page, saved.first);
            const second = await resumeStorage(peer, saved.second);
            await verifyCopy(first, child, [parent, child], [parent]);
            expect(await pendingTasks(first)).toEqual(saved.pending);
            expect(await historyRows(first)).toEqual({ queued: 1, receipts: 1, snapshots: 2 });
            expect(await historyRows(second)).toEqual({ queued: 0, receipts: 0, snapshots: 1 });
            expect(await completeFrom(second, [child])).toEqual({ ...saved.gap, copied: [], reads: [] });

            await resumeEditor(page, first, 'Child');
            await openSyncPanel(page);
            await expectProgress(page, 1, true);
            await resumeEditor(peer, second, 'Child');
            await openSyncPanel(peer);
            const { panel } = stopControls(peer);
            await panel.locator('summary').filter({ hasText: 'Local version history' }).click();
            await expect(panel).toContainText('Versions waiting for ancestors · 1');
            await expect(panel).toContainText('Complete branches · 0');
            await verifyDownload(peer, child, 'pending');
            expect(await historyRows(second)).toEqual({ queued: 0, receipts: 0, snapshots: 1 });
            expect(await completeFrom(second, [child, parent])).toEqual({
                ...complete, copied: [parent.id], reads: [parent.id]
            });
            await expect(panel).toContainText('Versions waiting for ancestors · 0');
            await expect(panel).toContainText('Complete branches · 1');
            await expect(panel.getByRole('button', { name: /history incomplete/ })).toHaveCount(0);
            await verifyDownload(peer, child);
            await expect(panel).not.toContainText('Storage receipts for this version · 1 of 1');

            await page.getByRole('button', { name: 'Back to vault', exact: true }).click();
            await editEntry(page, 'Child', 'Grandchild');
            await expect(page.getByText('Queued uploads · 2', { exact: true }).first()).toBeVisible();
            const latest = await checkSaved(first, 'Grandchild', 3);
            expect(latest.parents).toEqual([child.id]);
            await openSyncPanel(page);
            await expectProgress(page, 2, false);
            const pending = await pendingTasks(first);
            expect(pending).toContainEqual(saved.pending[0]);
            return { latest, pending };
        });

        const history = [parent, child, latest];
        await runPair(async (page, peer) => {
            const first = await resumeStorage(page, saved.first);
            const second = await resumeStorage(peer, saved.second);
            await verifyCopy(first, latest, history, [parent, latest]);
            expect(await pendingTasks(first)).toEqual(pending);
            expect(await historyRows(first)).toEqual({ queued: 2, receipts: 1, snapshots: 3 });
            expect((await checkSaved(second, 'Child', 2)).primary).toEqual(child.primary);
            expect(await historyRows(second)).toEqual({ queued: 0, receipts: 0, snapshots: 2 });
            expect(await completeFrom(second, [parent, child])).toEqual({ ...complete, copied: [], reads: [] });
            await resumeEditor(page, first, 'Grandchild');
            await openSyncPanel(page);
            await expectProgress(page, 2, false);
            await resumeEditor(peer, second, 'Child');

            const { replay, stats } = await connectDelivery({ ...first, receiver });
            expect(await replay(parent.id)).toEqual({
                confirmed: true, proof: true, queued: 1, writes: 0,
                heads: [child.id], missing: [], bytes: parent.primary
            });
            expect(stats).toEqual({ lookups: 1, payloads: 0, writes: 0 });
            expect(await pendingTasks(first)).toEqual(pending.filter(task => task.revisionId === latest.id));
            await verifyCopy(first, latest, history, [latest]);
            expect(await historyRows(first)).toEqual({ queued: 1, receipts: 2, snapshots: 3 });
            await expectProgress(page, 1, false);

            expect(await replay(latest.id)).toEqual({
                confirmed: true, proof: true, queued: 0, writes: 1,
                heads: [latest.id], missing: [], bytes: latest.primary
            });
            expect(stats).toEqual({ lookups: 2, payloads: 1, writes: 1 });
            await expectProgress(page, 0, true);
        });

        await runPair(async (page, peer) => {
            const first = await resumeStorage(page, saved.first);
            const second = await resumeStorage(peer, saved.second);
            await verifyCopy(first, latest, history, []);
            expect(await historyRows(first)).toEqual({ queued: 0, receipts: 3, snapshots: 3 });
            expect((await checkSaved(second, 'Child', 2)).primary).toEqual(child.primary);
            expect(await historyRows(second)).toEqual({ queued: 0, receipts: 0, snapshots: 2 });
            await resumeEditor(page, first, 'Grandchild');
            await openSyncPanel(page);
            await expectProgress(page, 0, true);
        });
    });
