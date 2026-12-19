import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { revisionInbox, Stored } from '../../extensions/device-sync/tests/revision-inbox-fixture';
import { editEntry, goOnline, historyRows, openSettings, openSyncPanel, reopen, simulateOffline } from '../core/queue-editor';
import { localVersion } from '../core/queue-forks';
import { configuredDevices } from '../core/queue-target';
import { revisionFixture } from '../core/revision-fixture';
import { openInbox } from './inbox-worker';

declare global {
    interface Window { revisionInbox: typeof revisionInbox }
}

test('the editor recovers a lost SQLite receipt after both endpoints reopen using live discovery', async ({ page }) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'inbox-'));
    const directory = join(root, 'storage');
    const bundle = join(root, 'cli.js');
    const writes: string[] = [];
    let receiver: BrowserContext | undefined;
    let worker: Awaited<ReturnType<typeof openInbox>> | undefined;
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
        await node.exposeFunction('readSnapshot', (vaultId: string, revisionId: string) => {
            if (vaultId !== vault) throw Error('Unexpected inbox vault');
            return inbox.read(revisionId);
        });
        await node.exposeFunction('saveSnapshot', async (input: Stored) => {
            await inbox.put(input);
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
        const pending = { queued: 1, snapshots: 1, receipts: 0 };
        await expect.poll(rows).toEqual(pending);
        console.log('PASS selected through settings, offline edit queued');
        const historyOnDisk = () => JSON.parse(cli('list', '--vault', target.vaultId));
        await attachStore(first, target.vaultId);
        await first.evaluate(({ list, secret }) => window.revisionInbox.start(list, secret, true), { list, secret });
        await goOnline(page);
        try {
            await expect.poll(() => first.evaluate(() => window.revisionInbox.state()), { timeout: 80000 }).toBe('interrupted');
        } finally { await progress(first); }
        await stopReceiver();
        expect(writes.length).toBe(1);
        expect(historyOnDisk().revisions).toHaveLength(1);
        expect(await rows()).toEqual(pending);
        console.log('PASS SQLite committed once and editor retained the unconfirmed task');

        await reopen(page, password, 'Offline edit');
        const second = await openReceiver();
        await attachStore(second, target.vaultId);
        await second.evaluate(({ list, secret }) => window.revisionInbox.start(list, secret, false), { list, secret });
        await goOnline(page);
        try {
            await expect.poll(rows, { timeout: 80000 }).toEqual({ queued: 0, snapshots: 1, receipts: 1 });
        } finally { await progress(second); }
        expect(writes.length).toBe(1);
        console.log('PASS receiver process restart and editor reload recovered receipt without retransmission');
        await editEntry(page, 'Offline edit', 'Subsequent edit');
        // Do not wait for delivery before editing again. Both versions must
        // survive even if the first connection attempt needs to be retried.
        await expect.poll(async () => (await rows()).snapshots).toBe(2);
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
        }, { timeout: 60000 }).toEqual({ queued: 0, snapshots: 3, receipts: 3 });
        expect(new Set(writes).size).toBe(3);
        expect(writes.length).toBe(3);
        const latest = await localVersion(editor);
        await stopReceiver();
        const history = historyOnDisk();
        expect(history.revisions).toHaveLength(3);
        expect(history.missing.length).toBe(0);
        expect(history.pending.length).toBe(0);
        expect(history.heads.length === 1 && history.heads[0] === latest.id).toBe(true);
        await reopen(page, password, 'Latest edit');
        expect(await rows()).toEqual({ queued: 0, snapshots: 3, receipts: 3 });
        await openSyncPanel(page);
        await expect(vault).toContainText('Storage receipts for this version · 1 of 1');
        console.log('PASS restarted CLI, three durable versions, three receipts and one matching head after reload');
    } finally {
        try { await stopReceiver(); }
        finally { rmSync(root, { recursive: true, force: true }); }
    }
});
