import { expect, type Page } from '@playwright/test';
import * as kdbx from '../../core/db/lib';
import { addQueuedControl, resumePrimary } from './control';
import { connectDelivery } from '../core/queue-delivery';
import type { RevisionReceipt } from '../../shared/sync/src/revision';
import type { QueuedRevision } from '../../shared/sync/src/revision-queue';
import { enableDelivery, observeIdleReceiver } from './receiver';
import {
    checkSaved, editEntry, goOnline, historyRows, offlineEditor, openSavedEditor, openSettings, openSyncPanel,
    reopen, stopControls, testReceiver, type EditorStorage, type OfflineEditor
} from '../core/queue-editor';
import { verifyCopy, type Saved } from '../core/queue-forks';
import { readInboxes } from './inboxes';
import { checkpoint, pendingTasks, resumeEditor, resumeStorage, test } from '../core/queue-restart';
import { loadStorage } from '../core/revision-fixture';

type Client = EditorStorage & Pick<OfflineEditor, 'password'>;

async function expectProgress(page: Page, queued: number, confirmed: boolean) {
    const { panel } = stopControls(page);
    await expect(panel).toContainText('Queued uploads · ' + queued);
    await expect(panel).toContainText('Storage receipts for this version · ' + (confirmed ? 1 : 0) + ' of 1');
}

async function save(page: Page, client: Client, from: string, title: string, snapshots: number, queued: number) {
    await editEntry(page, from, title);
    await expect.poll(() => historyRows(client)).toMatchObject({ snapshots, queued });
    return checkSaved(client, title, snapshots);
}

// Only read from the receiver's disk. Reopen every historical file separately,
// then use the other browser's actual editor for the latest one.
async function readBack(storage: Page, client: Client, versions: [Saved, string][]) {
    const copies = await readInboxes(storage, client);
    expect(copies).toHaveLength(versions.length);
    for (const [saved, title] of versions) {
        const copy = copies.find(row => row.revision.revisionId === saved.id);
        if (!copy) throw Error('missing delivered version');
        expect(copy).toEqual({ revision: saved.revision, history: saved.primary });
        const reopened = await kdbx.Kdbx.load(Uint8Array.from(copy.history).buffer,
            new kdbx.Credentials(kdbx.ProtectedValue.fromString(client.password)));
        expect(reopened.getDefaultGroup().entries[0].fields.get('Title')).toBe(title);
    }
    const [latest, title] = versions[versions.length - 1];
    const head = copies.find(row => row.revision.revisionId === latest.id)!;
    await openSettings(await storage.context().newPage(), { title, bytes: head.history });
}

for (const startup of [false, true]) {
    const trigger = startup ? 'opening a saved vault online' : 'coming online after an offline restart';
    test(trigger + ' automatically delivers a queued edit once', async ({ runPair }) => {
        test.setTimeout(150_000);
        await runPair.withReceiver(async (storage, startSender) => {
            await loadStorage(storage);
            const receiver = await testReceiver(storage);
            const saved = await startSender(async page => {
                const client = await offlineEditor(page, { receiver });
                const stats = await enableDelivery(page, client);
                await reopen(page, client.password, 'Travel');
                const parent = await save(page, client, 'Travel', 'Parent', 1, 1);
                await openSyncPanel(page);
                await expectProgress(page, 1, false);
                expect(stats).toEqual({ lookups: 0, payloads: 0, writes: 0 });
                return { client: checkpoint(client), parent };
            });

            await startSender(async page => {
                const client = await resumeStorage(page, saved.client);
                const stats = await enableDelivery(page, { ...client, receiver });
                await verifyCopy(client, saved.parent, [saved.parent], [saved.parent]);
                if (startup) {
                    await page.bringToFront();
                    await page.goto('/next.html');
                    await openSavedEditor(page, client.password, 'Parent');
                    await openSyncPanel(page);
                } else {
                    await resumeEditor(page, client, 'Parent');
                    await openSyncPanel(page);
                    await expectProgress(page, 1, false);
                    expect(stats.lookups).toBe(0);
                    await goOnline(page);
                }
                // No test-side retry or call to the publisher.
                await expectProgress(page, 0, true);
                expect(stats).toEqual({ lookups: 1, payloads: 1, writes: 1 });
                expect(await historyRows(client)).toEqual({ queued: 0, receipts: 1, snapshots: 1 });
                await verifyCopy(client, saved.parent, [saved.parent], []);
                await readBack(storage, client, [[saved.parent, 'Parent']]);
            });
        });
    });
}

async function duplicateConfirmation(client: Client, row: QueuedRevision) {
    return client.other.evaluate(async ({ target: { id, vaultId, peer }, row }) => {
        const { open, allow, fileRecords } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const proofs = fileRecords(id, 'revisions', vaultId, 'stored');
            const [proof] = await cache.values(IDBKeyRange.only(proofs.key(peer, row.revisionId)));
            if (!proof) throw Error('missing persisted receipt');
            return await cache.stores(id, vaultId).queue.acknowledge(row, proof as RevisionReceipt, allow);
        } finally { cache.db.close(); }
    }, { target: client.target, row });
}

async function interruptParent(page: Page, receiver: OfflineEditor['receiver']) {
    const app = await offlineEditor(page, { receiver });
    await reopen(page, app.password, 'Travel');
    const parent = await save(page, app, 'Travel', 'Parent', 1, 1);
    const [pending] = await pendingTasks(app);
    expect(pending.revisionId).toBe(parent.id);
    const lost = await enableDelivery(page, app, async (stage, id) => {
        if (stage === 'write' && id === parent.id) throw Error('interrupted after storage commit');
    });
    await goOnline(page);
    await expect.poll(() => lost.writes).toBe(1);
    // Reopening restores the simulated offline state. Deliver just the child
    // to force the order independently of the queue's revision-ID ordering.
    await reopen(page, app.password, 'Parent');
    expect(lost).toEqual({ lookups: 1, payloads: 1, writes: 1 });
    expect(await historyRows(app)).toEqual({ queued: 1, receipts: 0, snapshots: 1 });
    const delivery = await connectDelivery(app);
    const child = await save(page, app, 'Parent', 'Child', 2, 2);
    expect(child.parents).toEqual([parent.id]);
    expect(await delivery.replay(child.id)).toMatchObject({
        confirmed: true, proof: true, queued: 1, writes: 1, bytes: child.primary
    });
    expect(await pendingTasks(app)).toEqual([pending]);
    const latest = await save(page, app, 'Child', 'Grandchild', 3, 2);
    expect(latest.parents).toEqual([child.id]);
    const control = await addQueuedControl(page, app);
    await openSyncPanel(page);
    await expectProgress(page, 2, false);
    expect(delivery.stats).toEqual({ lookups: 1, payloads: 1, writes: 1 });
    return {
        client: checkpoint(app), parent, child, latest, pending,
        control: { target: control.target, saved: control.saved, tasks: await pendingTasks(control) }
    };
}

type Interrupted = Awaited<ReturnType<typeof interruptParent>>;

async function checkControl(primary: Client, saved: Interrupted) {
    const control = { ...primary, target: saved.control.target };
    const version = saved.control.saved;
    await verifyCopy(control, version, [version], [version]);
    expect(await pendingTasks(control)).toEqual(saved.control.tasks);
    expect(await historyRows(control)).toEqual({ queued: 1, receipts: 0, snapshots: 1 });
}

for (const ordered of [true, false]) {
    const recovery = ordered ? 'a delayed parent confirmation' : 'automatic recovery of the whole queue';
    test(recovery + ' preserves the latest edit and a second vault across both restarts', async ({ runPair }) => {
        test.setTimeout(180_000);
        const saved = await runPair.withReceiver(async (storage, startSender) => {
            await loadStorage(storage);
            const receiver = await testReceiver(storage);
            const interrupted = await startSender(page => interruptParent(page, receiver));
            const { parent, child, latest, pending } = interrupted;
            const history = [parent, child, latest];
            await startSender(async page => {
                const client = await resumeStorage(page, interrupted.client);
                const stats = await enableDelivery(page, { ...client, receiver });
                await verifyCopy(client, latest, history, [parent, latest]);
                await checkControl(client, interrupted);
                await resumePrimary(page, client, 'Grandchild');
                await openSyncPanel(page);
                await expectProgress(page, 2, false);
                if (ordered) {
                    const delayed = await connectDelivery({ ...client, receiver });
                    expect(await delayed.replay(parent.id)).toMatchObject({
                        confirmed: true, proof: true, queued: 1, writes: 0, bytes: parent.primary
                    });
                    expect(delayed.stats).toEqual({ lookups: 1, payloads: 0, writes: 0 });
                    expect(await duplicateConfirmation(client, pending)).toBe(false);
                    await verifyCopy(client, latest, history, [latest]);
                    await checkControl(client, interrupted);
                    await expectProgress(page, 1, false);
                }
                await goOnline(page);
                await expectProgress(page, 0, true);
                expect(stats).toEqual({ lookups: ordered ? 1 : 2, payloads: 1, writes: 1 });
                expect(await duplicateConfirmation(client, pending)).toBe(false);
                await verifyCopy(client, latest, history, []);
                await checkControl(client, interrupted);
                expect(await historyRows(client)).toEqual({ queued: 0, receipts: 3, snapshots: 3 });
            });
            return interrupted;
        });

        // Both browsers have exited. Keep the receiver's original disk profile,
        // discard every live handle and open the received files from scratch.
        await runPair(async (page, storage) => {
            await loadStorage(storage);
            const client = await resumeStorage(page, saved.client);
            await resumePrimary(page, client, 'Grandchild');
            const requests = await observeIdleReceiver(page);
            await goOnline(page);
            await openSyncPanel(page);
            await expectProgress(page, 0, true);
            await verifyCopy(client, saved.latest, [saved.parent, saved.child, saved.latest], []);
            await checkControl(client, saved);
            expect(await historyRows(client)).toEqual({ queued: 0, receipts: 3, snapshots: 3 });
            await readBack(storage, client, [[saved.parent, 'Parent'], [saved.child, 'Child'], [saved.latest, 'Grandchild']]);
            expect(requests).toEqual([]);
        });
    });
}
