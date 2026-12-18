import { expect, type Page } from '@playwright/test';
import { buffer } from 'node:stream/consumers';
import { readFile as readBytes, writeFile } from 'node:fs/promises';
import * as kdbx from '../../core/db/lib';
import { connectDelivery } from '../core/queue-delivery';
import {
    checkSaved, editEntry, goOnline, historyRows, offlineEditor, reopen, testReceiver, type OfflineEditor
} from '../core/queue-editor';
import { completeFrom, verifyCopy, type Saved } from '../core/queue-forks';
import { readInboxes } from './inboxes';
import { checkpoint, resumeEditor, resumeStorage, test } from '../core/queue-restart';
import { loadStorage, revisionFixture } from '../core/revision-fixture';
import { activateVaultUtility } from '../core/vault-utilities';
import { observeIdleReceiver } from './receiver';

function readFile(bytes: number[], password: string) {
    return kdbx.Kdbx.load(Uint8Array.from(bytes).buffer,
        new kdbx.Credentials(kdbx.ProtectedValue.fromString(password)));
}

async function downloadDraft(page: Page) {
    await activateVaultUtility(page, 'Settings');
    await page.getByRole('tab', { name: 'Database', exact: true }).click();
    const form = page.getByRole('form', { name: 'Database settings: Tasks', exact: true });
    const [download] = await Promise.all([
        page.waitForEvent('download'),
        form.getByRole('button', { name: 'Download KDBX', exact: true }).click()
    ]);
    const stream = await download.createReadStream();
    if (!stream) throw Error('Missing recovery file');
    return [...await buffer(stream)];
}

async function saveTogether(page: Page, app: OfflineEditor, base: Saved) {
    const tab = await page.context().newPage();
    try {
        // Standalone windows are single-instance. First check the normal UI,
        // then model a pre-existing writer using the production save adapter.
        await tab.goto('/next.html');
        await expect(tab.getByRole('heading', { name: 'KeeWebX is already open' })).toBeVisible();
        await expect(tab.locator('#unlock')).toHaveCount(0);
        await revisionFixture('state', new URL(page.url()).origin)(tab);
        const writer = await tab.evaluateHandle(target => window.revisionState.editor({ target }), app.target);
        const db = await readFile(base.primary, app.password);
        const secondary = 'Second tab';
        db.getDefaultGroup().entries[0].fields.set('Title', secondary);
        const candidate = [...new Uint8Array(await db.save())];

        const primary = 'Main tab';
        await page.bringToFront();
        await editEntry(page, 'Baseline', primary);
        await expect(page.locator('#sync-state')).toHaveClass(/sync--pending/);
        await verifyCopy(app, base, [base], []);
        // Both tabs have observed the same file before either starts saving.
        // Accept either commit order. Only an explicit conflict may return
        // the writer's unsaved bytes for independent recovery.
        const [unsaved] = await Promise.all([
            writer.evaluate(async (editor, bytes) => {
                const copy = Uint8Array.from(bytes);
                try {
                    await editor.commit(copy.buffer);
                } catch (error) {
                    if (!(error instanceof Error) || error.message !== 'changed on disk') throw error;
                    return [...copy];
                } finally { editor.dispose(); }
            }, candidate),
            page.keyboard.press('ControlOrMeta+s')
        ]);
        await expect(page.locator('.command-status')).toContainText(unsaved ? 'Saved in browser' : 'Could not save');
        await expect(page.locator('#entry-title')).toHaveText(primary);
        // A rejected editor can export its draft. The adapter has no UI,
        // so the fixture keeps the independent candidate in that case.
        return {
            title: unsaved ? primary : secondary,
            rejected: unsaved ? secondary : primary,
            recovery: unsaved ?? await downloadDraft(page)
        };
    } finally { await tab.close(); }
}

test('two tabs racing a single save leave one recoverable edit and one delivered version after cold restart',
    async ({ runPair }, info) => {
        test.setTimeout(120_000);
        const copy = info.outputPath('uncommitted.kdbx');
        const saved = await runPair(async (page, peer) => {
            const storage = await peer.context().newPage();
            await loadStorage(storage);
            const first = await offlineEditor(page, { autoSave: false, receiver: await testReceiver(storage) });
            await reopen(page, first.password, 'Travel');
            await editEntry(page, 'Travel', 'Baseline');
            await page.keyboard.press('ControlOrMeta+s');
            await expect(page.locator('.command-status')).toContainText('Saved in browser');
            const base = await checkSaved(first, 'Baseline', 1);
            const { replay, stats } = await connectDelivery(first);
            const before = await replay(base.id);
            expect(before).toMatchObject({ confirmed: true, proof: true, queued: 0, writes: 1, bytes: base.primary });
            await reopen(page, first.password, 'Baseline');

            const { title, rejected, recovery } = await saveTogether(page, first, base);
            await writeFile(copy, Uint8Array.from(recovery));
            const latest = await checkSaved(first, title, 2);
            expect(latest.parents).toEqual([base.id]);
            await verifyCopy(first, latest, [base, latest], [latest]);
            const after = await replay(latest.id);
            expect(after).toMatchObject({
                confirmed: true, proof: true, queued: 0, writes: 1, heads: [latest.id], missing: [], bytes: latest.primary
            });
            expect(stats).toEqual({ lookups: 2, payloads: 2, writes: 2 });

            // The peer opens only what its independent test store received.
            if (!after.bytes) throw Error('Missing delivered copy');
            const second = await offlineEditor(peer, { initial: { title, bytes: after.bytes } });
            const inbox = await readInboxes(storage, first);
            expect((await completeFrom(second, inbox)).copied).toEqual([base.id, latest.id]);
            expect((await checkSaved(second, title, 2)).primary).toEqual(latest.primary);
            return { first: checkpoint(first), second: checkpoint(second), base, latest, title, rejected };
        });

        await runPair(async (page, peer) => {
            const { latest, base, title } = saved;
            const first = await resumeStorage(page, saved.first);
            const second = await resumeStorage(peer, saved.second);
            const storage = await peer.context().newPage();
            await loadStorage(storage);
            const inbox = await readInboxes(storage, first);
            expect(inbox).toHaveLength(2);
            for (const { revision, history } of [base, latest]) expect(inbox).toContainEqual({ revision, history });
            const unchanged = async () => {
                await verifyCopy(first, latest, [base, latest], []);
                expect(await historyRows(first)).toEqual({ queued: 0, receipts: 2, snapshots: 2 });
                expect((await checkSaved(second, title, 2)).primary).toEqual(latest.primary);
                expect(await historyRows(second)).toEqual({ queued: 0, receipts: 0, snapshots: 2 });
            };
            await unchanged();
            await Promise.all([resumeEditor(page, first, title), resumeEditor(peer, second, title)]);
            const requests = await observeIdleReceiver(page);
            await goOnline(page);
            const recovered = await readFile([...await readBytes(copy)], first.password);
            expect(recovered.getDefaultGroup().entries[0].fields.get('Title')).toBe(saved.rejected);
            expect(await completeFrom(second, inbox)).toEqual({
                heads: [latest.id], missing: [], pending: [], reads: [], copied: []
            });
            await unchanged();
            expect(requests).toEqual([]);
        });
    });
