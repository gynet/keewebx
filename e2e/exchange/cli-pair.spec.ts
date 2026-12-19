import { expect, test as base } from '@playwright/test';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { openSyncPanel } from '../core/queue-editor';

const password = 'disposable fixture';
const deviceName = 'CLI fixture';

function startNode(executable: string, config: string) {
    const child = spawn(executable, ['start', '--config', config], { stdio: ['pipe', 'pipe', 'ignore'] });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    let failed = false, paired = false, online = false;
    let code: string | undefined;
    let snapshot: 'saved' | 'unchanged' | undefined;
    child.once('error', () => { failed = true; });
    child.stdin.once('error', () => { failed = true; });
    // Never include the invitation, comparison code or unfiltered CLI output in a report.
    createInterface({ input: child.stdout }).on('line', line => {
        code ??= /^Compare code: ([a-fA-F0-9]{5} [a-fA-F0-9]{5})$/.exec(line)?.[1];
        if (line === 'Device paired.') paired = true;
        if (line === 'Peer online.') online = true;
        if (line === 'Peer offline.') online = false;
        if (line === 'Snapshot saved.') snapshot ??= 'saved';
        if (line === 'Snapshot unchanged.') snapshot ??= 'unchanged';
    });
    function waitFor(message: string, condition: () => boolean, timeout = 90_000) {
        return expect.poll(() => {
            if (failed || child.exitCode !== null || child.signalCode !== null) throw Error('Headless node stopped early');
            return condition();
        }, { timeout, message }).toBe(true);
    }
    return {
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
            return waitFor('Waiting for the shared vault to reach the store', () => snapshot === expected);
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
        checkBackup() {
            if (!/^Stored: 1 vault, 1 revision, [1-9]\d* ciphertext bytes\.$/.test(run('status', store)) ||
                !/^Verified 1 signed revisions and [1-9]\d* ciphertext bytes\.$/.test(run('check', store))) {
                throw Error('Expected one verified encrypted backup');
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
    await page.getByLabel('Other device name').fill(deviceName);
});

test('start pairs once and stays online, restart reuses the pairing and unpair keeps the backup', async ({ page, cli }) => {
    const first = cli.start();
    await first.invitation(cli.invitationFile);
    const panel = page.locator('.device-sync__pair');
    await panel.locator('input[type=file]:not([capture])').setInputFiles(cli.invitationFile);
    const code = await panel.locator('.device-sync__code').innerText({ timeout: 90_000 });
    const devices = page.getByRole('region', { name: 'Paired devices' });
    const member = devices.getByText(deviceName, { exact: true });
    const status = devices.locator('.device-sync__member [data-presence]');
    async function online(node: ReturnType<typeof startNode>) {
        await Promise.all([node.online(), expect(status).toHaveText('Online', { timeout: 90_000 })]);
        await expect(devices.getByText('1 of 1 online', { exact: true })).toBeVisible();
    }

    // The same start process must pair, stay alive and accept the browser's first catalog.
    await Promise.all([first.confirm(code), member.waitFor({ timeout: 45_000 })]);
    await online(first);
    cli.checkDevices(1);
    cli.checkEmpty();
    const kind = page.getByLabel('Device type for ' + deviceName, { exact: true });
    await kind.selectOption('headless');
    const hint = page.getByText('Pairing alone does not send files.', { exact: false });
    await expect(hint).toBeVisible();

    await page.reload();
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
    await openSyncPanel(page);
    await member.waitFor({ timeout: 15_000 });
    await expect(kind).toHaveValue('headless');
    await expect(hint).toBeVisible();
    await expect(page.getByRole('group', { name: 'Storage destinations' })).toHaveCount(0);
    // Opening Mesh reconnects a saved node even before the first share.
    const catalog = devices.locator('.shared-vaults details').first();
    await expect(catalog).toHaveJSProperty('open', true);
    await expect(catalog).toContainText('while the node saves an encrypted copy.');
    await online(first);
    const share = catalog.getByRole('checkbox', { name: 'Share Empty fixture with ' + deviceName, exact: true });
    await expect(share).not.toBeChecked();
    cli.checkEmpty();
    await share.click();
    await expect(share).toBeChecked();
    await first.snapshot('saved');
    await online(first);
    await cli.stop();
    cli.checkBackup();
    await expect(status).toHaveText(/^(Not connected|Connecting…)$/, { timeout: 45_000 });
    await expect(devices.getByText('0 of 1 online', { exact: true })).toBeVisible();

    // Leave the browser untouched. Reopening the config must not issue another invitation.
    const invitationStamp = () => statSync(cli.invitationFile, { throwIfNoEntry: false })?.ctimeMs;
    const before = invitationStamp();
    const second = cli.start();
    await online(second);
    await second.snapshot('unchanged');
    await expect(kind).toHaveValue('headless');
    await expect(member).toBeVisible();
    await expect(share).toBeChecked();
    expect(invitationStamp()).toBe(before);
    cli.checkDevices(1);
    cli.checkBackup();
    cli.unpair();
    await second.expectStopped();
    await cli.stop();
    cli.checkDevices(0);
    cli.checkBackup();
});
