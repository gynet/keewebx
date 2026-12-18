import { expect, test, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { copyFile, readFile } from 'node:fs/promises';
import { Credentials, CryptoEngine, Kdbx, ProtectedValue } from '../../core/db/lib';
import { argon2 } from '../../core/db/test/test-support/argon2';
import { activateEntryAction } from '../entry-actions';
import { editEntry } from './queue-editor';
import { activateVaultUtility } from './vault-utilities';

const password = 'disposable round trip fixture';
const original = 'Trip plan';
const edited = 'Train tickets';
const returned = 'Tickets collected';
const filename = 'tickets.bin';
const attachment = Buffer.from([0, 10, 13, 65, 128, 255, 0]);

async function fixture(minor: number) {
    CryptoEngine.setArgon2Impl(argon2);
    const db = Kdbx.create(new Credentials(ProtectedValue.fromString(password)), 'Travel');
    db.header.versionMinor = minor;
    const entry = db.createEntry(db.getDefaultGroup());
    entry.fields.set('Title', original);
    entry.binaries.set(filename, await db.createBinary(Uint8Array.from(attachment).buffer));
    return Buffer.from(await db.save());
}

async function openCopy(page: Page, buffer: Buffer, title: string) {
    await page.goto('./index.html');
    await page.setInputFiles('#open-file-input', { name: 'Travel.kdbx', mimeType: 'application/octet-stream', buffer });
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
    await expect(page.locator('.entry-row').filter({ hasText: title })).toBeVisible();
    await expect(page.locator('.side__vault-location')).toHaveText('Browser storage');
}

async function downloadCopy(page: Page, path: string) {
    await expect(page.locator('#sync-state')).toHaveText('Up to date');
    await activateVaultUtility(page, 'Settings');
    await page.getByRole('tab', { name: 'Database', exact: true }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download KDBX', exact: true }).click();
    await (await download).saveAs(path);
}

// Keep the independent reader's XML in memory. Match only direct children so
// a title inside a history record cannot stand in for the current title.
async function readTitles(page: Page, xml: string) {
    return page.evaluate(xml => {
        const document = new DOMParser().parseFromString(xml, 'application/xml');
        function title(entry: Element) {
            const fields = Array.from(entry.querySelectorAll(':scope > String'));
            const field = fields.find(row => row.querySelector('Key')?.textContent === 'Title');
            return field?.querySelector('Value')?.textContent;
        }
        return Array.from(document.querySelectorAll('Root > Group > Entry'), entry => ({
            current: title(entry),
            history: Array.from(entry.querySelectorAll(':scope > History > Entry'), title)
        }));
    }, xml);
}

async function checkReturn(page: Page, bytes: Buffer, path: string) {
    await openCopy(page, bytes, returned);
    await page.locator('.entry-row').filter({ hasText: returned }).click();
    const attachments = page.getByRole('region', { name: 'Attachments', exact: true });
    const row = attachments.locator(`[data-attachment="${filename}"]`);
    const pending = page.waitForEvent('download');
    await row.getByRole('button', { name: 'Download', exact: true }).click();
    const download = await pending;
    expect(download.suggestedFilename()).toBe(filename);
    await download.saveAs(path);
    expect(await readFile(path)).toEqual(attachment);

    await activateEntryAction(page, 'History');
    const history = page.getByRole('dialog', { name: 'Entry history' });
    await expect(history.getByRole('combobox', { name: 'Version' })).toHaveValue('2');
    for (const expected of [edited, original]) {
        await history.getByRole('button', { name: 'Previous version' }).click();
        await expect(history.locator('[aria-label="History field: Title"] dd')).toHaveText(expected);
    }
}

for (const minor of [0, 1]) {
    test(`KeePassXC reads a KDBX 4.${minor} download and sends its history and attachment back to KeeWebX`,
        async ({ page, browser, baseURL }, info) => {
            const cli = process.env.KEEWEBX_KEEPASSXC_CLI;
            if (!cli) return test.skip(true, 'Set KEEWEBX_KEEPASSXC_CLI to the local keepassxc-cli executable.');
            const run = (...args: string[]) => execFileSync(cli, args, {
                input: password + '\n', timeout: 10_000, stdio: 'pipe'
            });
            const saved = info.outputPath('download.kdbx');
            const copy = info.outputPath('returned.kdbx');
            const extracted = info.outputPath('desktop.bin');

            await openCopy(page, await fixture(minor), original);
            await editEntry(page, original, edited);
            await downloadCopy(page, saved);
            const bytes = await readFile(saved);
            // The two little-endian version words follow the 8-byte KDBX signature.
            expect(bytes.readUInt16LE(8)).toBe(minor);
            expect(bytes.readUInt16LE(10)).toBe(4);
            const xml = run('export', '--quiet', '--format', 'xml', saved).toString('utf8');
            expect(await readTitles(page, xml)).toEqual([{ current: edited, history: [original] }]);
            run('attachment-export', '--quiet', saved, edited, filename, extracted);
            expect(await readFile(extracted)).toEqual(attachment);

            await copyFile(saved, copy);
            run('edit', '--quiet', '--title', returned, copy, edited);
            const clean = await browser.newContext({ baseURL, serviceWorkers: 'block' });
            try {
                await checkReturn(await clean.newPage(), await readFile(copy), info.outputPath('browser.bin'));
            } finally {
                await clean.close();
            }
            expect(await readFile(saved)).toEqual(bytes);
        });
}
