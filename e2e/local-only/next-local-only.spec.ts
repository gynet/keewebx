import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, expect } from '@playwright/test';
import * as kdbx from '../../modules/db/lib';
import { argon2 } from '../../modules/db/test/test-support/argon2';
import { activateVaultUtility } from '../core/vault-utilities';

test('without Device Sync a standalone offline build edits and exports a readable vault', async ({ page, context }) => {
    const dir = process.env.KEEWEBX_LOCAL_DIST || resolve(__dirname, '../../dist');
    const script = await readFile(resolve(dir, 'js/next.js'), 'utf8');
    expect(script).not.toMatch(/keewebx-pair-v1|deviceSync\.v1|relay\.damus\.io/);
    await context.setOffline(true);
    const sockets: string[] = [];
    page.on('websocket', socket => sockets.push(socket.url()));
    await page.addInitScript(() => {
        Object.defineProperty(window, 'RTCPeerConnection', { value: undefined });
        localStorage.setItem('deviceSync.v1', JSON.stringify({
            enabled: true, network: { relays: ['wss://example.org'], stun: [] }
        }));
    });
    const password = 'test-only';
    const credentials = () => new kdbx.Credentials(kdbx.ProtectedValue.fromString(password));
    kdbx.CryptoEngine.setArgon2Impl(argon2);
    const db = kdbx.Kdbx.create(credentials(), 'Offline');
    db.createEntry(db.getDefaultGroup()).fields.set('Title', 'Original');
    await page.goto(pathToFileURL(resolve(dir, 'next.html')).href);
    await expect(page.locator('#open-file-input')).toBeAttached();
    await expect(page.getByRole('button', { name: 'Pair a device' })).toHaveCount(0);
    await page.locator('#open-file-input').setInputFiles({
        name: 'Offline.kdbx', mimeType: 'application/octet-stream', buffer: Buffer.from(await db.save())
    });
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
    await page.locator('.entry-row').filter({ hasText: 'Original' }).click();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const editor = page.locator('.entry-editor');
    await editor.getByLabel('Title', { exact: true }).fill('Offline edit');
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('#sync-state')).toHaveText(/Saved in browser|Up to date/);
    await activateVaultUtility(page, 'Settings');
    await page.getByRole('tab', { name: 'Database', exact: true }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download KDBX', exact: true }).click();
    const bytes = new Uint8Array(await readFile(await (await download).path()));
    const reopened = await kdbx.Kdbx.load(bytes.buffer, credentials());
    expect(reopened.getDefaultGroup().entries[0].fields.get('Title')).toBe('Offline edit');
    await page.click('#settings-back');
    await activateVaultUtility(page, 'Extensions');
    await expect(page.getByRole('button', { name: 'WebDAV', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Device Sync', exact: true })).toHaveCount(0);
    expect(sockets).toEqual([]);
});
