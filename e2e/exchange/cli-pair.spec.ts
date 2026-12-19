import { expect, test as base, type Locator } from '@playwright/test';
import { spawn, spawnSync } from 'node:child_process';
import EventEmitter from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { openSyncPanel } from '../core/queue-editor';

const password = 'disposable fixture';
const deviceName = 'Headless';
const browserName = 'Test browser';
const deliveryEvents = new Set([
    'discovery.started', 'webrtc.direct', 'webrtc.relay', 'peer.offline',
    'snapshot.saved', 'snapshot.unchanged', 'snapshot.confirmed'
]);

// Expose only known event names to Playwright, never diagnostic lines or their metadata.
function deliveryHistory(profile: string): string[] {
    const lines = readFileSync(join(profile, 'diagnostics.jsonl'), 'utf8').split('\n');
    const history: string[] = [];
    for (const line of lines.slice(0, -1)) {
        let event: unknown;
        try { event = JSON.parse(line)?.event; }
        catch { throw Error('Invalid Headless diagnostic record'); }
        if (typeof event === 'string' && deliveryEvents.has(event)) history.push(event);
    }
    return history;
}

function startNode(executable: string, config: string) {
    const child = spawn(executable, ['start', '--config', config], { stdio: ['pipe', 'pipe', 'ignore'] });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    let failed = false, paired = false, online = false;
    let code: string | undefined;
    const snapshots = { saved: 0, unchanged: 0 };
    child.once('error', () => { failed = true; });
    child.stdin.once('error', () => { failed = true; });
    // Narrow to Node's emitter alongside the browser events shim in the shared TS project.
    if (!(child.stdout instanceof EventEmitter)) throw Error('Missing Headless output stream');
    // Never include the invitation, comparison code or unfiltered CLI output in a report.
    createInterface({ input: child.stdout }).on('line', line => {
        code ??= /^Compare code: ([a-fA-F0-9]{5} [a-fA-F0-9]{5})$/.exec(line)?.[1];
        if (line === 'Device paired.') paired = true;
        if (line === 'Peer online.') online = true;
        if (line === 'Peer offline.') online = false;
        if (line === 'Snapshot saved.') snapshots.saved++;
        if (line === 'Snapshot unchanged.') snapshots.unchanged++;
    });
    function waitFor(message: string, condition: () => boolean, timeout = 90_000) {
        return expect.poll(() => {
            if (failed || child.exitCode !== null || child.signalCode !== null) throw Error('Headless node stopped early');
            return condition();
        }, { timeout, message }).toBe(true);
    }
    return {
        async suspend(verify: () => Promise<void>) {
            const before = snapshots.unchanged;
            if (!child.kill('SIGSTOP')) throw Error('Could not pause the fixture');
            try {
                await verify();
            } finally {
                if (!child.kill('SIGCONT')) throw Error('Could not resume the fixture');
            }
            const started = Date.now();
            await waitFor('Waiting for automatic recovery and deduplication',
                () => online && snapshots.unchanged > before, 130_000);
            console.log('Reconnected and verified unchanged backup after resume in ms', Date.now() - started);
        },
        async expectStopped() {
            await expect.poll(() => child.exitCode, { timeout: 15_000,
                message: 'Waiting for unpair to stop the running node' }).toBe(0);
        },
        invitation(path: string) {
            return waitFor('Waiting for the first invitation', () =>
                (statSync(path, { throwIfNoEntry: false })?.size ?? 0) > 0, 20_000);
        },
        async confirm(displayed: string) {
            await waitFor('Waiting for the CLI prompt', () => !!code, 30_000);
            if (!code || code !== displayed) throw Error('The two comparison codes differ');
            child.stdin.end('yes\n');
            await waitFor('Waiting for pairing to complete', () => paired, 45_000);
        },
        online() {
            return waitFor('Waiting for the paired browser to connect', () => online);
        },
        snapshot(expected: 'saved' | 'unchanged') {
            return waitFor('Waiting for the shared vault to reach the store', () => snapshots[expected] > 0);
        },
        async stop() {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
            const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000);
            try { await closed; }
            finally { clearTimeout(timeout); }
            if (failed || child.exitCode !== 0) throw Error('Headless node did not shut down cleanly');
        }
    };
}

function nodeFixture(executable: string, root: string) {
    const profile = join(root, 'profile');
    const store = join(root, 'store');
    const invitationFile = join(root, 'invite.kwx-pair');
    const config = join(root, 'node.json');
    writeFileSync(config, JSON.stringify({ profile, store, invitationFile }), { mode: 0o600, flag: 'wx' });
    function run(...args: string[]) {
        const result = spawnSync(executable, args, {
            stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8',
            timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 4096
        });
        if (result.error || result.status !== 0) throw Error('CLI command failed: ' + args[0]);
        return result.stdout.trim();
    }
    let node: ReturnType<typeof startNode> | undefined;
    return {
        invitationFile,
        start() {
            if (node) throw Error('The previous node is still running');
            node = startNode(executable, config);
            return node;
        },
        async stop() {
            const active = node;
            node = undefined;
            await active?.stop();
        },
        unpair() {
            run('unpair', '--config', config);
        },
        checkDevices(count: number) {
            if (run('devices', '--profile', profile) !== 'Saved devices: ' + count + '.') {
                throw Error('Unexpected number of paired devices');
            }
        },
        checkEmpty() {
            if (run('status', store) !== 'Stored: 0 vaults, 0 revisions, 0 ciphertext bytes.') {
                throw Error('The store should be empty before sharing');
            }
        },
        async directSession(catalog: 'empty' | 'restored') {
            const history = deliveryHistory(profile);
            const start = history.lastIndexOf('discovery.started');
            expect(start).toBeGreaterThanOrEqual(0);
            expect(history).not.toContain('webrtc.relay');
            const expected = ['discovery.started', 'webrtc.direct'];
            if (catalog === 'restored') expected.push('snapshot.unchanged', 'snapshot.confirmed');
            await expect.poll(() => deliveryHistory(profile).slice(start), { timeout: 10_000 }).toEqual(expected);
            return start + expected.length;
        },
        async expectDeliverySince(offset: number) {
            // A fresh discovery, disconnect or replacement connection would also appear here.
            await expect.poll(() => deliveryHistory(profile).slice(offset), { timeout: 10_000 })
                .toEqual(['snapshot.saved', 'snapshot.confirmed']);
        },
        checkBackup(revisions = 1) {
            const count = revisions === 1 ? '1 revision' : revisions + ' revisions';
            const status = /^Stored: 1 vault, (\d+ revisions?), ([1-9]\d*) ciphertext bytes\.$/.exec(run('status', store));
            if (!status || status[1] !== count ||
                run('check', store) !== `Verified ${revisions} signed revisions and ${status[2]} ciphertext bytes.`) {
                throw Error('Unexpected number of verified encrypted backups');
            }
        }
    };
}

const test = base.extend<{ cli: ReturnType<typeof nodeFixture> }>({
    // A fixture has its own teardown window even if the test times out during discovery.
    cli: async ({}, use) => {
        const executable = process.env.KEEWEBX_HEADLESS_EXECUTABLE;
        if (!executable || !isAbsolute(executable)) throw Error('Set KEEWEBX_HEADLESS_EXECUTABLE to an absolute path');
        const root = mkdtempSync(join(realpathSync(tmpdir()), 'cli-pair-'));
        try {
            const cli = nodeFixture(executable, root);
            try { await use(cli); }
            finally { await cli.stop(); }
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
});

test.beforeEach(async ({ page }) => {
    await page.goto('/next.html');
    await page.locator('#create-vault').click();
    await page.getByLabel('Vault name', { exact: true }).fill('Empty fixture');
    await page.getByLabel('Master password', { exact: true }).fill(password);
    await page.getByLabel('Confirm password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Create vault', exact: true }).click();
    await expect(page.locator('#sync-state')).toHaveText('Up to date', { timeout: 30_000 });
    const enabled = await openSyncPanel(page);
    await enabled.check();
    const self = page.locator('.device-sync__self');
    await self.getByRole('button', { name: 'Rename this device', exact: true }).click();
    await self.getByLabel('This device name', { exact: true }).fill(browserName);
    await self.getByRole('button', { name: 'Save name', exact: true }).click();
    await expect(self.locator('strong')).toHaveText(browserName);
});

test('start pairs once and stays online, restart reuses the pairing and unpair keeps the backup', async ({ page, cli }) => {
    const first = cli.start();
    await first.invitation(cli.invitationFile);
    const panel = page.locator('.device-sync__pair');
    await panel.locator('input[type=file]:not([capture])').setInputFiles(cli.invitationFile);
    const code = await panel.locator('.device-sync__code').innerText({ timeout: 90_000 });
    const devices = page.getByRole('region', { name: 'Paired devices' });
    const member = devices.locator('.device-sync__member-name strong');
    const status = devices.locator('.device-sync__member [data-presence]');
    const meshBackup = page.locator('.device-sync__vault .vault-headless');
    const homeBackup = page.locator(':is(.side__content, .open-vaults__item) > .vault-headless');
    const sharing = page.locator('.device-sync__vault details.vault-sharing');
    async function manageSharing() {
        const summary = sharing.locator(':scope > summary');
        await expect(summary).toContainText('Manage sharing');
        if (!await sharing.evaluate(el => el.hasAttribute('open'))) await summary.click();
        await expect(sharing).toHaveJSProperty('open', true);
    }
    async function confirmed(backup: Locator) {
        await expect(backup).toBeVisible({ timeout: 30_000 });
        await expect(backup).toContainText(deviceName);
        await expect(backup).toHaveAttribute('data-presence', 'online', { timeout: 30_000 });
        await expect(backup).toHaveAttribute('data-backup', 'confirmed', { timeout: 30_000 });
        await expect(backup).toContainText('Backup confirmed for this version');
        await expect(page.getByText('Waiting for the other device')).toHaveCount(0);
    }
    async function online(node: ReturnType<typeof startNode>) {
        await Promise.all([node.online(), expect(status).toHaveText('Online', { timeout: 90_000 })]);
        await expect(devices.getByText('1 of 1 online', { exact: true })).toBeVisible();
    }

    // The same start process must pair, stay alive and accept the browser's first catalog.
    await Promise.all([first.confirm(code), member.waitFor({ timeout: 45_000 })]);
    await expect(member).toHaveText(deviceName);
    await online(first);
    cli.checkDevices(1);
    cli.checkEmpty();
    const kind = page.getByLabel('Device type for ' + deviceName, { exact: true });
    await expect(kind).toHaveValue('headless');
    await expect(devices.locator('.vault-sharing, .vault-offers')).toHaveCount(0);

    await page.reload();
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
    await openSyncPanel(page);
    await member.waitFor({ timeout: 15_000 });
    await expect(member).toHaveText(deviceName);
    await expect(page.locator('.device-sync__self strong')).toHaveText(browserName);
    await expect(kind).toHaveValue('headless');
    await expect(page.getByRole('group', { name: 'Storage destinations' })).toHaveCount(0);
    // Opening Mesh reconnects a saved node even before the first share.
    await online(first);
    await expect(sharing).toHaveJSProperty('open', false);
    await manageSharing();
    const share = sharing.getByRole('checkbox', { name: 'Share Empty fixture with ' + deviceName, exact: true });
    await expect(share).not.toBeChecked();
    await expect(meshBackup).toHaveCount(0);
    cli.checkEmpty();
    const beforeShare = await cli.directSession('empty');
    await share.click();
    await expect(share).toBeChecked();
    await first.snapshot('saved');
    await online(first);
    await confirmed(meshBackup);
    await cli.expectDeliverySince(beforeShare);
    await cli.stop();
    cli.checkBackup();
    await expect(status).toHaveText(/^(Not connected|Connecting…)$/, { timeout: 45_000 });
    await expect(devices.getByText('0 of 1 online', { exact: true })).toBeVisible();

    // A fresh app session must resume the saved grant before Mesh is ever opened.
    await page.reload();
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
    // Once Mesh is enabled the browser reports local persistence separately from peer status.
    const localSave = page.locator('#sync-state');
    await expect(localSave).toHaveText('Saved in browser', { timeout: 30_000 });
    await expect(devices).toHaveCount(0);
    const invitationStamp = () => statSync(cli.invitationFile, { throwIfNoEntry: false })?.ctimeMs;
    const before = invitationStamp();
    const second = cli.start();
    await second.online();
    await second.snapshot('unchanged');
    await confirmed(homeBackup);
    cli.checkBackup();

    if (process.env.KEEWEBX_TEST_SUSPEND === '1') {
        await second.suspend(async () => {
            const started = Date.now();
            await expect(homeBackup).toHaveAttribute('data-presence', 'disconnected', { timeout: 36_000 });
            console.log('Detected suspended peer in ms', Date.now() - started);
            await expect(homeBackup).toHaveAttribute('data-backup', 'confirmed');
            // Keep the process paused beyond the node's 45-second sleep threshold.
            await page.waitForTimeout(Math.max(0, 50_000 - (Date.now() - started)));
            await expect(homeBackup).not.toHaveAttribute('data-presence', 'online');
        });
        await confirmed(homeBackup);
        cli.checkBackup();
    }
    // Editing and saving with the settings panel closed must deliver exactly one new revision.
    const beforeEdit = await cli.directSession('restored');
    await page.getByRole('button', { name: 'New entry', exact: true }).click();
    const editor = page.locator('.entry-editor');
    await editor.getByLabel('Title', { exact: true }).fill('Saved with Mesh closed');
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('.entry-row').filter({ hasText: 'Saved with Mesh closed' })).toBeVisible();
    await expect(localSave).toHaveText('Saved in browser', { timeout: 30_000 });
    await second.snapshot('saved');
    await expect(devices).toHaveCount(0);
    await confirmed(homeBackup);
    await cli.expectDeliverySince(beforeEdit);
    cli.checkBackup(2);

    await openSyncPanel(page);
    await online(second);
    await confirmed(meshBackup);
    await expect(kind).toHaveValue('headless');
    await expect(member).toHaveText(deviceName);
    await manageSharing();
    await expect(share).toBeChecked();
    expect(invitationStamp()).toBe(before);
    cli.checkDevices(1);
    cli.checkBackup(2);
    cli.unpair();
    await second.expectStopped();
    await cli.stop();
    cli.checkDevices(0);
    cli.checkBackup(2);
});
