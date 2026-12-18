import { expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import {
    checkSaved, editEntry, expectRemoved, goOnline, historyRows, openSyncPanel, remoteEditor,
    removeFromSyncPanel, reopen, stopControls, type EditorStorage
} from '../core/queue-editor';
import { completeFrom, mergeDialog, showBranches, verifyCopy, verifyDownload, type Saved } from '../core/queue-forks';
import {
    checkpoint, duplicateConfirmation, pendingTasks, resumeEditor, resumeStorage, test, type BrowserPair
} from '../core/queue-restart';
import { loadStorage } from '../core/revision-fixture';
import { readInboxes } from '../pair/inboxes';
import { observeIdleReceiver } from '../pair/receiver';
import { channel, type Channel } from './channel';
import { forward, inbox, storedReceipts } from './delivery';

const delivered = (app: EditorStorage, receipts: number) =>
    expect.poll(() => historyRows(app), { timeout: 180_000 }).toMatchObject({ queued: 0, receipts });

async function review(page: Page, app: EditorStorage, left: Saved, versions: Saved[]) {
    await verifyDownload(page, left);
    const cancel = await mergeDialog(page, 'Review branches');
    await cancel.dialog.getByRole('radio', { name: /Left$/ }).check();
    await cancel.dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(cancel.dialog).toHaveCount(0);
    await verifyCopy(app, left, versions, []);
    const review = await mergeDialog(page, 'Review branches');
    await review.dialog.getByRole('radio', { name: /Right$/ }).check();
    await review.save.click();
    await expect(review.dialog).toHaveCount(0);
}

async function exchangeEdits(storage: Page, withSender: BrowserPair['withSender'], wire: Channel, host: boolean) {
    await loadStorage(storage);
    const local = await inbox(storage, wire);
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    await wire.send('ready', { commit, peer: local.peer });
    const remote = await wire.receive<{ commit: string; peer: string }>('ready');
    expect(remote.commit).toBe(commit);
    expect(remote.peer).not.toBe(local.peer);
    console.log('Editors connected at', commit, process.arch, storage.context().browser()?.browserType().name());

    const saved = await withSender(async page => {
        if (!host) {
            const base = await local.accept('base');
            const initial = { title: 'Common version', bytes: base.history };
            const app = await remoteEditor(page, remote.peer, initial);
            expect((await completeFrom(app, [base])).copied).toEqual([base.id]);
            await reopen(page, app.password, initial.title);
            return { client: checkpoint(app), base, pending: [] };
        }
        const app = await remoteEditor(page, remote.peer);
        const finish = await forward(page, wire, ['base-lookup', 'base-save']);
        await reopen(page, app.password, 'Travel');
        await editEntry(page, 'Travel', 'Common version');
        await expect.poll(() => pendingTasks(app)).toHaveLength(1);
        const base = await checkSaved(app, 'Common version', 1);
        const pending = await pendingTasks(app);
        await goOnline(page);
        await finish();
        expect(await historyRows(app)).toEqual({ queued: 1, receipts: 0, snapshots: 1 });
        expect(await pendingTasks(app)).toEqual(pending);
        return { client: checkpoint(app), base, pending };
    });

    const result = await withSender(async page => {
        const { base, client } = saved;
        const app = await resumeStorage(page, client);
        expect(await pendingTasks(app)).toEqual(saved.pending);
        const finish = await forward(page, wire, host ?
            ['retry-lookup', 'left-lookup', 'left-save', 'merge-lookup', 'merge-save'] :
            ['right-lookup', 'right-save']);
        await resumeEditor(page, app, 'Common version');
        if (host) {
            await goOnline(page);
            await delivered(app, 1);
            await verifyCopy(app, base, [base], []);
            await reopen(page, app.password, 'Common version');
        } else {
            expect(await local.recover(base.id)).toEqual(base);
        }
        console.log('Recovered confirmation after restart with one payload');
        const title = host ? 'Left' : 'Right';
        await editEntry(page, 'Common version', title);
        await expect.poll(() => pendingTasks(app)).toHaveLength(1);
        const own = await checkSaved(app, title, 2);
        expect(own.parents).toEqual([base.id]);
        if (host) {
            expect(await duplicateConfirmation(app, saved.pending[0])).toBe(false);
            await verifyCopy(app, own, [base, own], [own]);
            console.log('Duplicate receipt left the new edit queued');
        }
        await wire.send('edited', own.id);
        const remoteId = await wire.receive<string>('edited');
        expect(remoteId).not.toBe(own.id);
        await goOnline(page);
        const incoming = await local.accept(host ? 'right' : 'left');
        expect(incoming.id).toBe(remoteId);
        expect(incoming.revision.parents).toEqual([base.id]);
        await delivered(app, host ? 2 : 1);
        const heads = [own.id, incoming.id].sort();
        expect(await completeFrom(app, [base, incoming])).toEqual({
            heads, copied: [incoming.id], reads: [incoming.id], missing: [], pending: []
        });
        const [left, right] = host ? [own, incoming] : [incoming, own];
        expect(left.revision.deviceId).toBe(base.revision.deviceId);
        expect(right.revision.deviceId).not.toBe(left.revision.deviceId);
        const versions = [base, left, right];
        await verifyCopy(app, own, versions, []);
        await showBranches(page, 2);
        await verifyDownload(page, right);
        let merged: Saved;
        if (host) {
            await review(page, app, left, versions);
            await delivered(app, 3);
            merged = await checkSaved(app, 'Right', 4);
        } else {
            merged = await local.accept('merge');
            expect(await completeFrom(app, [merged])).toEqual({
                heads: [merged.id], copied: [merged.id], reads: [merged.id], missing: [], pending: []
            });
            await verifyCopy(app, right, [...versions, merged], []);
            await stopControls(page).panel.getByRole('button', { name: 'Use newer version', exact: true }).click();
            const dialog = page.getByRole('dialog');
            await dialog.getByRole('button', { name: 'Use this version', exact: true }).click();
            await expect(dialog).toHaveCount(0);
        }
        await finish();
        expect(merged.revision.parents).toEqual(heads);
        expect(merged.revision.deviceId).toBe(left.revision.deviceId);
        versions.push(merged);
        await verifyCopy(app, merged, versions, []);
        expect(local.stats()).toEqual(host ? { lookups: 1, payloads: 1, writes: 1 } : { lookups: 4, payloads: 3, writes: 3 });
        return { versions, merged };
    });

    return { ...result, client: saved.client, target: local.target() };
}

test('independent editors recover a lost reply and converge across restarts', async ({ runPair }, info) => {
    const side = process.env.EXCHANGE_SIDE;
    if (side !== 'host' && side !== 'runner') throw Error('Missing role');
    const host = side === 'host';
    const root = info.outputPath('exchange');
    mkdirSync(root);
    const wire = channel(root, side);
    const { versions, merged, client, target } = await runPair.withReceiver((storage, withSender) =>
        exchangeEdits(storage, withSender, wire, host));

    await runPair(async (page, storage) => {
        await loadStorage(storage);
        const received = await readInboxes(storage, { target });
        const [base, left, right] = versions;
        const expected = host ? [right] : [base, left, merged];
        expect(received).toHaveLength(expected.length);
        for (const { revision, history } of expected) expect(received).toContainEqual({ revision, history });
        const app = await resumeStorage(page, client);
        const unexpected = await observeIdleReceiver(page);
        await resumeEditor(page, app, 'Right');
        const copies = await verifyCopy(app, merged, versions, []);
        expect(await completeFrom(app, versions)).toEqual({
            heads: [merged.id], copied: [], reads: [], pending: [], missing: []
        });
        await goOnline(page);
        await showBranches(page, 1);
        expect(await historyRows(app)).toEqual({ queued: 0, receipts: host ? 3 : 1, snapshots: 4 });
        const receipts = await storedReceipts(app, versions);
        // In [base, left, right, merge] order, only locally authored revisions have outbound receipts.
        expect(receipts).toEqual(host ? [true, true, false, true] : [false, false, true, false]);
        console.log('Reopened inbox and editor matched every payload and receipt');
        const ids = versions.map(copy => copy.id);
        await wire.send('reopened', ids);
        expect(await wire.receive('reopened')).toEqual(ids);
        console.log('Reopened history digest', createHash('sha256').update(JSON.stringify(ids)).digest('hex'));
        expect(unexpected).toEqual([]);
        console.log('Both editors reopened the same four revisions, one tip and no queued edits');
        const report = execFileSync('bun', ['--no-install', 'companions/headless/tests/exchange.ts'], {
            input: JSON.stringify(copies), encoding: 'utf8', timeout: 90_000
        });
        console.log(report.trim());
        if (!host) {
            const { stopSync, panel } = stopControls(page);
            await stopSync(false);
            await verifyCopy(app, merged, versions, []);
            await stopSync(true);
            await expect(panel).toContainText('Browser storage · P2P off');
            await verifyCopy(app, merged, versions, []);
            await removeFromSyncPanel(page);
            await expectRemoved(app);
        }
        expect(unexpected).toEqual([]);
    });

    await runPair.withSender(async page => {
        const app = await resumeStorage(page, client);
        if (host) {
            expect(await wire.receive('removed')).toEqual(merged.id);
            await resumeEditor(page, app, 'Right');
            await verifyCopy(app, merged, versions, []);
            const stored = await checkSaved(app, 'Right', 4);
            expect(stored.id).toEqual(merged.id);
            await openSyncPanel(page);
            await expect(stopControls(page).panel).toContainText('Queued uploads · 0');
            await wire.send('retained', stored.id);
        } else {
            await expectRemoved(app);
            await page.goto('/next.html');
            await expect(page.locator('#open-file')).toBeVisible();
            await expect(page.locator('.vault-row')).toHaveCount(0);
            await wire.send('removed', merged.id);
            expect(await wire.receive('retained')).toEqual(merged.id);
            await expectRemoved(app);
        }
        console.log('Restart confirmed local removal and retention on the other machine');
    });
});
