import { mkdirSync } from 'node:fs';
import { expect } from '@playwright/test';
import { checkSaved, editEntry, goOnline, historyRows, openSyncPanel, remoteEditor, reopen } from '../core/queue-editor';
import { verifyCopy } from '../core/queue-forks';
import { checkpoint, duplicateConfirmation, pendingTasks, resumeEditor, resumeStorage, test } from '../core/queue-restart';
import { observeIdleReceiver } from '../pair/receiver';
import { channel, sourceCommit } from './channel';
import { forward, storedReceipts } from './delivery';

test('the editor recovers two lost confirmations from a standalone SQLite receiver', async ({ runPair }, info) => {
    const root = info.outputPath('sender');
    mkdirSync(root);
    const wire = channel(root, 'host');
    const commit = sourceCommit();
    const remote = await wire.receive<{ commit: string; peer: string }>('ready');
    expect(remote.commit).toBe(commit);

    const start = await runPair.withSender(async page => {
        const app = await remoteEditor(page, remote.peer);
        const finish = await forward(page, wire, ['parent-lookup', 'parent-save']);
        await reopen(page, app.password, 'Travel');
        await editEntry(page, 'Travel', 'Parent');
        await expect.poll(() => pendingTasks(app)).toHaveLength(1);
        const parent = await checkSaved(app, 'Parent', 1);
        await wire.send('source', { commit, author: parent.revision.deviceId, vaultId: app.target.vaultId });
        const pending = await pendingTasks(app);
        await goOnline(page);
        await finish();
        expect(await historyRows(app)).toEqual({ queued: 1, snapshots: 1, receipts: 0 });
        expect(await pendingTasks(app)).toEqual(pending);
        return { state: checkpoint(app), versions: [parent], pending };
    });

    const { state, versions } = start;
    let pending = start.pending;
    for (const [previous, title] of [['Parent', 'Child'], ['Child', 'Latest']]) {
        pending = await runPair.withSender(async page => {
            const app = await resumeStorage(page, state);
            expect(await pendingTasks(app)).toEqual(pending);
            const finish = await forward(page, wire, [
                previous.toLowerCase() + '-retry-lookup', title.toLowerCase() + '-lookup', title.toLowerCase() + '-save'
            ]);
            await resumeEditor(page, app, previous);
            await goOnline(page);
            await expect.poll(() => historyRows(app), { timeout: 180000 }).toEqual({
                queued: 0, snapshots: versions.length, receipts: versions.length
            });
            expect(await storedReceipts(app, versions)).toEqual(versions.map(() => true));

            await reopen(page, app.password, previous);
            await editEntry(page, previous, title);
            await expect.poll(() => pendingTasks(app)).toHaveLength(1);
            const next = await checkSaved(app, title, versions.length + 1);
            expect(next.parents).toEqual([versions.at(-1)!.id]);
            versions.push(next);
            expect(await duplicateConfirmation(app, pending[0])).toBe(false);
            await verifyCopy(app, next, versions, [next]);
            expect(await storedReceipts(app, versions)).toEqual(versions.map(version => version.id !== next.id));
            await goOnline(page);
            await finish();
            const queued = title === 'Latest' ? 0 : 1;
            await expect.poll(() => historyRows(app)).toEqual({
                queued, snapshots: versions.length, receipts: versions.length - queued
            });
            return pendingTasks(app);
        });
    }

    expect(pending).toEqual([]);
    const ids = versions.map(version => version.id);
    expect(await wire.receive('verified')).toEqual(ids);
    await runPair.withSender(async page => {
        const app = await resumeStorage(page, state);
        const unexpected = await observeIdleReceiver(page);
        await resumeEditor(page, app, 'Latest');
        await goOnline(page);
        const confirmed = 'Storage receipts for this version · 1 of 1';
        const home = page.locator('.vault-storage');
        await expect(home).toBeVisible();
        await expect(home).toHaveText(confirmed);
        await openSyncPanel(page);
        const vault = page.getByRole('region', { name: 'Tasks', exact: true });
        await expect(vault.getByText(confirmed, { exact: true })).toBeVisible();
        expect(await storedReceipts(app, versions)).toEqual([true, true, true]);
        await verifyCopy(app, versions[2], versions, []);
        expect(unexpected).toEqual([]);
    });
    await wire.send('complete', ids);
    console.log('PASS three editor restarts, two fresh confirmations, no repeated upload');
});
