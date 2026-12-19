import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RevisionIndex } from '../../companions/headless/src/history';
import { openInbox, type InboxClient } from '../../companions/headless/src/inbox-client';
import type { revisionInbox, Stored } from '../../extensions/keewebx-mesh/tests/revision-inbox-fixture';
import { editEntry, goOnline, historyRows, openSettings, openSyncPanel, reopen, simulateOffline } from '../core/queue-editor';
import { localVersion } from '../core/queue-forks';
import { configuredDevices } from '../core/queue-target';
import { revisionFixture } from '../core/revision-fixture';

declare global {
    interface Window { revisionInbox: typeof revisionInbox }
}

test('the editor recovers a lost SQLite receipt after both endpoints reopen using live discovery', async ({ page }) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'inbox-'));
    const directory = join(root, 'storage');
    const bundle = join(root, 'cli.js');
    const writes: string[] = [];
    let receiver: BrowserContext | undefined;
    let worker: InboxClient | undefined;
    async function progress(node: Page) {
        const inbox = await node.evaluate(() => window.revisionInbox.progress());
        const active = await page.evaluate(async () => {
            const locks = (await navigator.locks.query()).held ?? [];
            return locks.filter(lock => lock.name?.startsWith('["keewebx-revision-')).length;
        });
        console.log('Delivery', JSON.stringify({ inbox, active, writes: writes.length }));
    }
    function cli(command: string, ...args: string[]) {
        return execFileSync('bun', ['--no-install', bundle, command, directory, ...args],
            { timeout: 10000, encoding: 'utf8' });
    }
    async function attachStore(node: Page, vault: string) {
        const inbox = await openInbox(bundle, directory, vault);
        worker = inbox;
        await node.exposeFunction('readSnapshot', async (vaultId: string, revisionId: string): Promise<Stored | null> => {
            if (vaultId !== vault) throw Error('Unexpected inbox vault');
            const row = await inbox.read(revisionId);
            return row ? { revision: row.revision, bytes: [...new Uint8Array(row.bytes)] } : null;
        });
        await node.exposeFunction('saveSnapshot', async (input: Stored) => {
            await inbox.put({ revision: input.revision, bytes: Uint8Array.from(input.bytes).buffer });
            writes.push(input.revision.revisionId);
        });
    }
    async function stopReceiver() {
        const closing = Promise.all([receiver?.close(), worker?.close()]);
        receiver = undefined;
        worker = undefined;
        await closing;
    }
    async function openReceiver() {
        receiver = await chromium.launchPersistentContext(join(root, 'profile'), {
            executablePath: process.env.KEEWEBX_CHROMIUM_EXECUTABLE, serviceWorkers: 'block'
        });
        const node = receiver.pages()[0];
        await revisionFixture('inbox', new URL(page.url()).origin)(node);
        return node;
    }
    try {
        execFileSync('bun', ['build', 'companions/headless/src/cli.ts', '--target=bun', '--outfile', bundle],
            { timeout: 30000 });
        cli('init');
        await simulateOffline(page);
        const { db, password, vault } = await openSettings(page);
        const first = await openReceiver();
        let secret = '';
        const { other, target, selection, list } = await configuredDevices(page, db.getDefaultGroup().uuid.id,
            async (owner, vaultId) => {
                const member = await first.evaluate(({ owner, vaultId }) =>
                    window.revisionInbox.prepare(owner, vaultId), { owner, vaultId });
                secret = member.secret;
                return member;
            });
        await reopen(page, password, 'Travel');
        await (await openSyncPanel(page)).check();
        const choice = vault.getByLabel('Send new versions of Tasks to Studio', { exact: true });
        await choice.click();
        await expect(choice).toBeChecked();
        const grantId = await selection();
        if (!grantId) throw Error('No storage destination');
        const editor = { other, target: { ...target, grantId } };
        const rows = () => historyRows(editor);
        await reopen(page, password, 'Travel');
        await editEntry(page, 'Travel', 'Offline edit');
        await expect.poll(rows).toEqual({ queued: 1, snapshots: 1, receipts: 0 });
        const oldest = (await localVersion(editor)).id;
        await editEntry(page, 'Offline edit', 'Second offline edit');
        await expect.poll(rows).toEqual({ queued: 2, snapshots: 2, receipts: 0 });
        await editEntry(page, 'Second offline edit', 'Third offline edit');
        const pending = { queued: 3, snapshots: 3, receipts: 0 };
        await expect.poll(rows).toEqual(pending);
        console.log('PASS selected through settings, three successive offline edits queued');
        const historyOnDisk = (): RevisionIndex => JSON.parse(cli('list', '--vault', target.vaultId));
        await attachStore(first, target.vaultId);
        await first.evaluate(({ list, secret }) => window.revisionInbox.start(list, secret, true), { list, secret });
        await goOnline(page);
        try {
            await expect.poll(() => first.evaluate(() => window.revisionInbox.state()), { timeout: 80000 }).toBe('interrupted');
        } finally { await progress(first); }
        await stopReceiver();
        expect(writes.length).toBe(1);
        const interrupted = historyOnDisk();
        expect(interrupted.revisions).toHaveLength(1);
        expect(interrupted.missing).toHaveLength(0);
        expect(interrupted.pending).toHaveLength(0);
        expect(interrupted.heads.length === 1 && interrupted.heads[0] === oldest).toBe(true);
        expect(await rows()).toEqual(pending);
        console.log('PASS first commit is a complete ancestor, all three unconfirmed tasks survived interruption');

        await reopen(page, password, 'Third offline edit');
        expect(await rows()).toEqual(pending);
        const second = await openReceiver();
        await attachStore(second, target.vaultId);
        await second.evaluate(({ list, secret }) => window.revisionInbox.start(list, secret, false), { list, secret });
        await goOnline(page);
        try {
            await expect.poll(rows, { timeout: 80000 }).toEqual({ queued: 0, snapshots: 3, receipts: 3 });
        } finally { await progress(second); }
        expect(writes.length).toBe(3);
        expect(new Set(writes).size).toBe(3);
        console.log('PASS receiver restart recovered the lost receipt and delivered only the two missing versions');
        await editEntry(page, 'Third offline edit', 'Subsequent edit');
        // Do not wait for delivery before editing again. Both versions must
        // survive even if the first connection attempt needs to be retried.
        await expect.poll(async () => (await rows()).snapshots).toBe(4);
        await editEntry(page, 'Subsequent edit', 'Latest edit');
        let last = '';
        await expect.poll(async () => {
            const status = await second.evaluate(() => window.revisionInbox.progress());
            const text = JSON.stringify(status);
            if (last !== text) {
                last = text;
                await progress(second);
            }
            return rows();
        }, { timeout: 60000 }).toEqual({ queued: 0, snapshots: 5, receipts: 5 });
        expect(new Set(writes).size).toBe(5);
        expect(writes.length).toBe(5);
        const latest = await localVersion(editor);
        await stopReceiver();
        const history = historyOnDisk();
        expect(history.revisions).toHaveLength(5);
        const parents = new Map(history.revisions.map(row => [row.revisionId, row.parents]));
        for (const [index, id] of writes.entries()) {
            expect(parents.get(id)).toEqual(index ? [writes[index - 1]] : []);
        }
        expect(history.missing.length).toBe(0);
        expect(history.pending.length).toBe(0);
        expect(history.heads.length === 1 && history.heads[0] === latest.id).toBe(true);
        await reopen(page, password, 'Latest edit');
        expect(await rows()).toEqual({ queued: 0, snapshots: 5, receipts: 5 });
        await openSyncPanel(page);
        await expect(vault).toContainText('Storage receipts for this version · 1 of 1');
        console.log('PASS restarted CLI, five ordered versions, five receipts and one matching head after reload');
    } finally {
        try { await stopReceiver(); }
        finally { rmSync(root, { recursive: true, force: true }); }
    }
});
