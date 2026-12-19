import { expect, test as base } from '@playwright/test';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { openSyncPanel } from '../core/queue-editor';

const password = 'disposable fixture';
const deviceName = 'CLI fixture';

interface Inviter {
    invitation: string;
    confirm(displayed: string): Promise<void>;
    checkSavedDevice(): void;
}

const test = base.extend<{ inviter: Inviter }>({
    // A fixture has its own teardown window even if the test times out during discovery.
    inviter: async ({}, use) => {
        const executable = process.env.KEEWEBX_HEADLESS_EXECUTABLE;
        if (!executable || !isAbsolute(executable)) throw Error('Set KEEWEBX_HEADLESS_EXECUTABLE to an absolute path');
        const root = mkdtempSync(join(realpathSync(tmpdir()), 'cli-pair-'));
        const invitation = join(root, 'invite.kwx-pair');
        const profile = join(root, 'profile');
        try {
            const cli = spawn(executable, ['pair', '--profile', profile, '--out', invitation], {
                stdio: ['pipe', 'pipe', 'pipe']
            });
            let failed = false;
            let code: string | undefined;
            let tail = '';
            const closed = new Promise<void>(resolve => cli.once('close', () => resolve()));
            cli.once('error', () => { failed = true; });
            cli.stdin.once('error', () => { failed = true; });
            cli.stderr.resume();
            cli.stdout.setEncoding('utf8').on('data', (chunk: string) => {
                // Prompts need not end with a newline and can straddle two reads.
                const output = tail + chunk;
                code ??= /Compare code: ([a-fA-F0-9]{5} [a-fA-F0-9]{5})/.exec(output)?.[1];
                tail = code ? '' : output.slice(-32);
            });
            function running() {
                if (failed || cli.exitCode !== null || cli.signalCode !== null) throw Error('CLI stopped before confirmation');
            }
            try {
                await expect.poll(() => {
                    running();
                    return (statSync(invitation, { throwIfNoEntry: false })?.size ?? 0) > 0;
                }, { timeout: 20_000, message: 'Waiting for the CLI invitation' }).toBe(true);
                await use({
                    invitation,
                    async confirm(displayed) {
                        await expect.poll(() => {
                            running();
                            return !!code;
                        }, { timeout: 30_000, message: 'Waiting for the CLI prompt' }).toBe(true);
                        if (!code || code !== displayed) throw Error('The two comparison codes differ');
                        cli.stdin.end('yes\n');
                        await closed;
                        if (failed || cli.exitCode !== 0) throw Error('The CLI did not complete pairing');
                    },
                    checkSavedDevice() {
                        const result = spawnSync(executable, ['devices', '--profile', profile], {
                            stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8',
                            timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 4096
                        });
                        // Never include unexpected process output in a failure report.
                        if (result.error || result.status !== 0 || result.stdout !== 'Saved devices: 1.\n') {
                            throw Error('The reopened CLI profile did not report one saved device');
                        }
                    }
                });
            } finally {
                if (cli.exitCode === null && cli.signalCode === null) cli.kill('SIGKILL');
                await closed;
            }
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

test('the editor remembers a CLI device paired through default discovery', async ({ page, inviter }) => {
    const panel = page.locator('.device-sync__pair');
    await panel.locator('input[type=file]:not([capture])').setInputFiles(inviter.invitation);
    const code = await panel.locator('.device-sync__code').innerText({ timeout: 90_000 });
    const member = page.getByRole('region', { name: 'Paired devices' }).getByText(deviceName, { exact: true });
    await Promise.all([inviter.confirm(code), member.waitFor({ timeout: 45_000 })]);
    inviter.checkSavedDevice();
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
    await expect(page.locator('.shared-vaults details').first()).toHaveJSProperty('open', false);
});
