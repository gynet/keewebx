import { expect, type Page } from '@playwright/test';
import { connectDelivery } from '../core/queue-delivery';
import {
    checkSaved, editEntry, goOnline, historyRows, offlineEditor, reopen, stopControls, testReceiver,
    type EditorStorage, type OfflineEditor
} from '../core/queue-editor';
import { completeFrom, mergeDialog, showBranches, verifyCopy, verifyDownload, type Saved } from '../core/queue-forks';
import { readInboxes } from './inboxes';
import { checkpoint, resumeEditor, resumeStorage, test } from '../core/queue-restart';
import { loadStorage } from '../core/revision-fixture';
import { enableDelivery } from './receiver';

async function expectDelivered(app: EditorStorage, receipts: number) {
    await expect.poll(() => historyRows(app), { timeout: 15_000 }).toMatchObject({ queued: 0, receipts });
}

async function verifyConvergence(storage: Page, first: EditorStorage, second: EditorStorage, versions: Saved[], merged: Saved) {
    const copies = await readInboxes(storage, first, second);
    expect(copies).toHaveLength(versions.length);
    for (const { revision, history } of versions) expect(copies).toContainEqual({ revision, history });
    for (const [app, receipts] of [[first, 3], [second, 1]] as const) {
        await verifyCopy(app, merged, versions, []);
        expect(await completeFrom(app, copies)).toEqual({
            heads: [merged.id], pending: [], missing: [], copied: [], reads: []
        });
        expect(await historyRows(app)).toEqual({ queued: 0, receipts, snapshots: 4 });
    }
}

async function createFork(page: Page, peer: Page, storage: Page, receiver: OfflineEditor['receiver']) {
    const first = await offlineEditor(page, { receiver });
    const preload = await connectDelivery(first);
    await reopen(page, first.password, 'Travel');
    await editEntry(page, 'Travel', 'Common version');
    await expect.poll(() => historyRows(first)).toMatchObject({ queued: 1 });
    const base = await checkSaved(first, 'Common version', 1);
    // Seed the common baseline before either editor is allowed to upload.
    expect(await preload.replay(base.id)).toMatchObject({ confirmed: true, proof: true, queued: 0, writes: 1 });

    const [initial] = await readInboxes(storage, first);
    const second = await offlineEditor(peer, {
        receiver, initial: { title: 'Common version', bytes: initial.history }
    });
    expect(first.target.vaultId).toBe(second.target.vaultId);
    expect(first.target.id).not.toBe(second.target.id);
    expect((await completeFrom(second, [initial])).copied).toEqual([base.id]);
    await reopen(peer, second.password, 'Common version');
    await Promise.all([
        editEntry(page, 'Common version', 'Left'),
        editEntry(peer, 'Common version', 'Right')
    ]);
    for (const app of [first, second]) await expect.poll(() => historyRows(app)).toMatchObject({ queued: 1 });
    const left = await checkSaved(first, 'Left', 2);
    const right = await checkSaved(second, 'Right', 2);
    expect(left.parents).toEqual([base.id]);
    expect(right.parents).toEqual([base.id]);

    // Reconnect together. Only the editors' own observers drain these
    // offline saves and the later online merge, with no manual retries.
    const fromLeft = await enableDelivery(page, first);
    const fromRight = await enableDelivery(peer, second);
    await Promise.all([goOnline(page), goOnline(peer)]);
    await Promise.all([expectDelivered(first, 2), expectDelivered(second, 1)]);
    const branches = await readInboxes(storage, first, second);
    expect(branches).toHaveLength(3);
    const parents = [left.id, right.id].sort();
    for (const [app, incoming] of [[first, right], [second, left]] as const) {
        expect(await completeFrom(app, branches)).toEqual({
            heads: parents, missing: [], pending: [], copied: [incoming.id], reads: [incoming.id]
        });
    }
    await Promise.all([showBranches(page, 2), showBranches(peer, 2)]);
    return { first, second, base, left, right, fromLeft, fromRight, parents };
}

async function reviewFork(page: Page, { first, second, base, left, right }: Awaited<ReturnType<typeof createFork>>) {
    await verifyDownload(page, left);
    await verifyDownload(page, right);
    const cancelled = await mergeDialog(page, 'Review branches');
    await cancelled.dialog.getByRole('radio', { name: /Right$/ }).check();
    await cancelled.dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(cancelled.dialog).toHaveCount(0);
    const fork = [base, left, right];
    await verifyCopy(first, left, fork, []);
    await verifyCopy(second, right, fork, []);

    const review = await mergeDialog(page, 'Review branches');
    await review.dialog.getByRole('radio', { name: /Left$/ }).check();
    await review.save.click();
    await expect(review.dialog).toHaveCount(0);
}

test('two offline editors cancel review and converge on one chosen branch across process restarts',
    async ({ runPair, page: storage }) => {
        test.setTimeout(180_000);
        await loadStorage(storage);
        const receiver = await testReceiver(storage);
        const saved = await runPair(async (page, peer) => {
            const fork = await createFork(page, peer, storage, receiver);
            await reviewFork(page, fork);
            const { first, second, base, left, right, parents, fromLeft, fromRight } = fork;
            await expectDelivered(first, 3);
            const merged = await checkSaved(first, 'Left', 4);
            expect(merged.parents).toEqual(parents);
            expect(merged.tasks).toEqual([]);
            expect(fromLeft).toEqual({ lookups: 2, payloads: 2, writes: 2 });
            expect(fromRight).toEqual({ lookups: 1, payloads: 1, writes: 1 });
            const copies = await readInboxes(storage, first, second);
            expect(await completeFrom(second, copies)).toEqual({
                heads: [merged.id], pending: [], missing: [], copied: [merged.id], reads: [merged.id]
            });
            const versions = [base, left, right, merged];
            await verifyCopy(second, right, versions, []);
            await stopControls(peer).panel.getByRole('button', { name: 'Use newer version', exact: true }).click();
            const dialog = peer.getByRole('dialog');
            await dialog.getByRole('button', { name: 'Use this version', exact: true }).click();
            await expect(dialog).toHaveCount(0);
            await verifyConvergence(storage, first, second, versions, merged);
            return { first: checkpoint(first), second: checkpoint(second), versions, merged };
        });

        await runPair(async (page, peer) => {
            const first = await resumeStorage(page, saved.first);
            const second = await resumeStorage(peer, saved.second);
            await verifyConvergence(storage, first, second, saved.versions, saved.merged);
            await Promise.all([resumeEditor(page, first, 'Left'), resumeEditor(peer, second, 'Left')]);
            await Promise.all([reopen(page, first.password, 'Left'), reopen(peer, second.password, 'Left')]);
            const fromLeft = await enableDelivery(page, { ...first, receiver });
            const fromRight = await enableDelivery(peer, { ...second, receiver });
            await Promise.all([goOnline(page), goOnline(peer)]);
            await Promise.all([showBranches(page, 1), showBranches(peer, 1)]);
            for (const tab of [page, peer]) {
                const { panel } = stopControls(tab);
                await expect(panel).toContainText('Queued uploads · 0');
                await expect(panel.getByRole('button', { name: 'Review branches' })).toHaveCount(0);
            }
            await storage.reload();
            await verifyConvergence(storage, first, second, saved.versions, saved.merged);
            for (const stats of [fromLeft, fromRight]) expect(stats).toEqual({ lookups: 0, payloads: 0, writes: 0 });
        });
    });
