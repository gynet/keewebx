import { expect } from '@playwright/test';
import { addQueuedControl, resumePrimary } from './control';
import { enableDelivery, observeIdleReceiver } from './receiver';
import { checkSaved, editEntry, goOnline, historyRows, openSyncPanel, stopControls, testReceiver } from '../core/queue-editor';
import { openCommonVersion, verifyCopy } from '../core/queue-forks';
import { readInboxes } from './inboxes';
import { checkpoint, pendingTasks, resumeEditor, resumeStorage, test } from '../core/queue-restart';
import { loadStorage } from '../core/revision-fixture';

test('stopping a vault survives restart without stopping its peer or another vault at the same destination',
    async ({ runPair, page: storage }) => {
        test.setTimeout(150_000);
        await loadStorage(storage);
        const receiver = await testReceiver(storage);
        const saved = await runPair(async (page, peer) => {
            const { first, second, base } = await openCommonVersion(page, peer, false, receiver);
            expect(first.target.peer).toBe(second.target.peer);
            expect(first.target.id).not.toBe(second.target.id);
            await editEntry(peer, 'Common version', 'Keep on this device');
            await expect.poll(() => pendingTasks(second)).toHaveLength(1);
            const local = await checkSaved(second, 'Keep on this device', 2);
            expect(local.parents).toEqual([base.id]);
            const control = await addQueuedControl(peer, second);
            await openSyncPanel(peer);
            const { panel, stopSync, stop } = stopControls(peer);
            const otherPanel = peer.locator('.device-sync__vault').filter({ hasText: 'Control' });
            const queued = 'Queued uploads · 1';
            await expect(panel).toContainText(queued);
            await expect(otherPanel).toContainText(queued);
            const before = await pendingTasks(second);
            const untouched = await pendingTasks(control);

            await stopSync(false);
            await expect(stop).toBeEnabled();
            await expect(panel).toContainText(queued);
            expect(await pendingTasks(second)).toEqual(before);
            await verifyCopy(second, local, [base, local], [local]);

            await stopSync(true);
            await expect(panel).toContainText('Browser storage · Mesh off');
            await expect(stop).toHaveCount(0);
            await expect(otherPanel).toContainText(queued);
            await verifyCopy(second, local, [base, local], []);
            await verifyCopy(first, base, [base], [base]);
            expect(await pendingTasks(control)).toEqual(untouched);
            return {
                first: checkpoint(first), second: checkpoint(second), base, local, untouched,
                control: control.target, retained: control.saved
            };
        });

        const { base, local, retained } = saved;
        await runPair(async (page, peer) => {
            const first = await resumeStorage(page, saved.first);
            const second = await resumeStorage(peer, saved.second);
            const control = { ...second, target: saved.control };
            await verifyCopy(second, local, [base, local], []);
            await verifyCopy(first, base, [base], [base]);
            await resumePrimary(peer, second, 'Keep on this device');
            await openSyncPanel(peer);
            const { panel, stop } = stopControls(peer);
            await expect(panel).toContainText('Browser storage · Mesh off');
            await expect(stop).toHaveCount(0);
            await peer.getByRole('button', { name: 'Back to vault', exact: true }).click();
            await editEntry(peer, 'Keep on this device', 'Local edit only');
            await expect(peer.locator('#sync-state')).toHaveText('Saved in browser');
            expect(await historyRows(second)).toEqual({ queued: 0, receipts: 0, snapshots: 2 });

            await resumeEditor(page, first, 'Common version');
            await editEntry(page, 'Common version', 'Continue on first device');
            await expect.poll(() => pendingTasks(first)).toHaveLength(2);
            const next = await checkSaved(first, 'Continue on first device', 2);
            expect(next.parents).toEqual([base.id]);
            await verifyCopy(first, next, [base, next], [base, next]);
            const stats = await enableDelivery(page, { target: first.target, receiver });
            expect(await readInboxes(storage, first)).toEqual([]);
            await goOnline(page);
            await expect.poll(() => historyRows(first)).toEqual({ queued: 0, receipts: 2, snapshots: 2 });
            expect(stats).toEqual({ lookups: 2, payloads: 2, writes: 2 });
            const delivered = await readInboxes(storage, first);
            expect(delivered).toHaveLength(2);
            for (const { revision, history } of [base, next]) expect(delivered).toContainEqual({ revision, history });
            await verifyCopy(first, next, [base, next], []);
            await resumePrimary(peer, second, 'Local edit only');
            const requests = await observeIdleReceiver(peer);
            await goOnline(peer);
            await openSyncPanel(peer);
            await expect(stopControls(peer).panel).toContainText('Browser storage · Mesh off');
            expect(await historyRows(second)).toEqual({ queued: 0, receipts: 0, snapshots: 2 });
            await verifyCopy(control, retained, [retained], [retained]);
            expect(await pendingTasks(control)).toEqual(saved.untouched);
            expect(await readInboxes(storage, second, control)).toEqual([]);
            expect(requests).toEqual([]);
        });
    });
