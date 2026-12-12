import { expect, test, type Page } from '@playwright/test';
import * as kdbx from '../../modules/db/lib';
import { argon2 } from '../../modules/db/test/test-support/argon2';
import { activateVaultUtility } from '../core/vault-utilities';

const password = 'snapshot regression password';
const keyFile = (buffer: Buffer) => ({ name: 'vault.keyx', mimeType: 'application/octet-stream', buffer });
let source: Buffer;
let key: Buffer;

test.beforeAll(async () => {
    kdbx.CryptoEngine.setArgon2Impl(argon2);
    key = Buffer.from(await kdbx.Credentials.createRandomKeyFile(2));
    const db = kdbx.Kdbx.create(new kdbx.Credentials(kdbx.ProtectedValue.fromString(password), key), 'Archive fixture');
    const entry = db.createEntry(db.groups[0]);
    entry.fields.set('Title', 'Original account');
    entry.fields.set('Password', kdbx.ProtectedValue.fromString('backup fixture secret'));
    entry.binaries.set('original.bin', await db.createBinary(new Uint8Array([0, 16, 128, 255]).buffer));
    entry.pushHistory();
    source = Buffer.from(await db.save());
});

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const history = (page: Page) => page.getByRole('region', { name: 'Backup history', exact: true });
const versions = (page: Page) => history(page).getByRole('listitem');
const recovery = (page: Page) => page.getByRole('dialog', { name: 'Recover an encrypted backup' });

async function unlock(page: Page, bytes: Buffer = source, name = 'Archive fixture.kdbx') {
    await page.locator('#open-file-input').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: bytes });
    await page.locator('#password').fill(password);
    await page.locator('#unlock-key-file').setInputFiles(keyFile(key));
    await page.locator('#unlock').click();
    await expect(page.locator('.entry-row')).toHaveCount(1, { timeout: 30_000 });
    await expect(page.locator('#sync-state')).toHaveText('Up to date', { timeout: 30_000 });
}

async function openHistory(page: Page, start = false) {
    await activateVaultUtility(page, 'Extensions', { start });
    await button(page, 'Browse').click();
    await button(page, 'Backup history').click();
    await expect(history(page)).toBeVisible();
}

async function capture(page: Page, count: number) {
    await button(page, 'Create backup').click();
    await expect(versions(page)).toHaveCount(count, { timeout: 30_000 });
    await expect(history(page)).toContainText('Encrypted backup saved in this browser.');
}

async function downloadVerifiedBackup(page: Page): Promise<Buffer> {
    const download = page.waitForEvent('download');
    await button(page, 'Download backup').click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^vault-backup-.+\.kdbx$/);
    const stream = await file.createReadStream();
    if (!stream) throw new Error('Missing encrypted backup download');
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
}

test('two encrypted versions survive reload and preview expiry, with offline verification and independent restore', async ({ page, context, browser, browserName }) => {
    await page.setViewportSize({ width: browserName === 'chromium' ? 1280 : 320, height: 800 });
    await page.goto('/next.html');
    await unlock(page);
    await openHistory(page);
    await capture(page, 1);
    await button(page, 'Back to vault').click();
    await activateVaultUtility(page, 'Settings');
    await page.getByRole('tab', { name: 'Database', exact: true }).click();
    await page.getByLabel('Vault name', { exact: true }).fill('Changed vault name');
    await button(page, 'Save database settings').click();
    await expect(page.getByRole('form', { name: /^Database settings:/ }).getByRole('status')).toContainText('Saved in browser storage');
    await button(page, 'Back to vault').click();
    await openHistory(page);
    await capture(page, 2);
    expect(await history(page).evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await page.screenshot({ path: test.info().outputPath('backup-history.png') });

    await page.reload();
    await page.clock.setFixedTime(new Date('2040-01-02T00:00:00.000Z'));
    const requests: string[] = [];
    page.on('request', request => {
        if (/^https?:/.test(request.url())) requests.push(request.url());
    });
    // WebKit's Playwright offline emulation also blocks local files and blob workers.
    // Block HTTP(S) there to preserve the browser's local file and crypto operations.
    const network = /^https?:/;
    if (browserName === 'webkit') await page.route(network, route => route.abort('internetdisconnected'));
    else await context.setOffline(true);
    await openHistory(page, true);
    await expect(versions(page)).toHaveCount(2);
    await expect(history(page)).toContainText('The preview has ended.');
    await expect(button(page, 'Create backup')).toHaveCount(0);
    await expect(versions(page).last()).toContainText('Encrypted backup');
    await versions(page).last().getByRole('button', { name: 'Recover', exact: true }).click();
    await recovery(page).getByLabel('Master password', { exact: true }).fill(password);
    await button(page, 'Verify backup').click();
    await expect(recovery(page).getByRole('alert')).toContainText('Could not verify these credentials');
    await recovery(page).getByLabel('Key file', { exact: true }).setInputFiles(keyFile(key));
    await button(page, 'Verify backup').click();
    await expect(recovery(page)).toContainText('Backup verified.', { timeout: 30_000 });
    const saved = await downloadVerifiedBackup(page);
    const db = await kdbx.Kdbx.load(Uint8Array.from(saved).buffer, new kdbx.Credentials(kdbx.ProtectedValue.fromString(password), key));
    expect(db.meta.name).toBe('Archive fixture');
    expect(db.groups[0].entries[0].fields.get('Password')).toBeInstanceOf(kdbx.ProtectedValue);
    expect(db.groups[0].entries[0].binaries.has('original.bin')).toBe(true);
    expect(db.groups[0].entries[0].history).toHaveLength(1);

    const remove = versions(page).last().getByRole('button', { name: /^Remove backup from/ });
    await remove.click();
    await expect(page.getByRole('dialog', { name: 'Remove encrypted backup?' })).toBeVisible();
    await button(page, 'Cancel').click();
    await expect(versions(page)).toHaveCount(2);
    await remove.click();
    await button(page, 'Remove backup').click();
    await expect(versions(page)).toHaveCount(1);
    expect(requests).toEqual([]);
    if (browserName === 'webkit') await page.unroute(network);
    else await context.setOffline(false);
    await page.reload();
    await openHistory(page, true);
    await expect(versions(page)).toHaveCount(1);

    const independent = await browser.newContext({ baseURL: page.url() });
    try {
        const other = await independent.newPage();
        await other.goto('/next.html');
        await unlock(other, saved, 'Recovered copy.kdbx');
        await expect(other.locator('.entry-row')).toContainText('Original account');
    } finally { await independent.close(); }
});

test('a build with the preview disabled still recovers snapshots on the same origin', async ({ page, browser }) => {
    await page.goto('/next.html');
    await openHistory(page, true);
    await expect(history(page)).toContainText('No backups in this browser.');
    const archiveExists = await page.evaluate(async () => {
        if (typeof indexedDB.databases !== 'function') return false;
        return (await indexedDB.databases()).some(({ name }) => name === 'backup-history');
    });
    expect(archiveExists).toBe(false);
    await button(page, 'Back to vault').click();

    await unlock(page);
    await openHistory(page);
    await capture(page, 1);

    const retired = new URL('/retired/next.html', page.url()).href;
    await page.goto(retired);
    await activateVaultUtility(page, 'Extensions', { start: true });
    await button(page, 'Browse').click();
    await expect(page.getByRole('region', { name: 'Backups', exact: true }).getByRole('button', {
        name: 'Backup history', exact: true
    })).toBeVisible();
    await button(page, 'Backup history').click();
    await expect(versions(page)).toHaveCount(1);
    await expect(history(page)).toContainText('The preview has ended.');
    await expect(button(page, 'Create backup')).toHaveCount(0);
    await button(page, 'Recover').click();
    await recovery(page).getByLabel('Master password', { exact: true }).fill(password);
    await recovery(page).getByLabel('Key file', { exact: true }).setInputFiles(keyFile(key));
    await button(page, 'Verify backup').click();
    await expect(recovery(page)).toContainText('Backup verified.', { timeout: 30_000 });
    const saved = await downloadVerifiedBackup(page);
    const credentials = new kdbx.Credentials(kdbx.ProtectedValue.fromString(password), key);
    const restored = await kdbx.Kdbx.load(Uint8Array.from(saved).buffer, credentials);
    expect(restored.groups[0].entries[0].fields.get('Title')).toBe('Original account');
    expect(restored.groups[0].entries[0].binaries.has('original.bin')).toBe(true);

    const fresh = await browser.newContext();
    try {
        const other = await fresh.newPage();
        await other.addInitScript(() => {
            const probe: { opened: boolean; result?: string } = { opened: false };
            (window as Window & { backupHistoryProbe?: typeof probe }).backupHistoryProbe = probe;
            const databases = IDBFactory.prototype.databases;
            if (new URL(location.href).searchParams.has('idb-fallback')) {
                Object.defineProperty(IDBFactory.prototype, 'databases', { configurable: true, value: undefined });
            } else if (typeof databases === 'function') {
                IDBFactory.prototype.databases = async function () {
                    const entries = await databases.call(this);
                    probe.result = 'enumerated';
                    return entries;
                };
            }
            const open = IDBFactory.prototype.open;
            IDBFactory.prototype.open = function (...args) {
                const request = open.apply(this, args);
                if (args[0] === 'backup-history') {
                    probe.opened = true;
                    request.addEventListener('error', () => { probe.result = request.error?.name; });
                    request.addEventListener('success', () => { probe.result = 'opened'; });
                }
                return request;
            };
        });
        for (const url of [retired, retired + '?idb-fallback']) {
            await other.goto(url);
            const enumerate = await other.evaluate(() => typeof indexedDB.databases === 'function');
            await activateVaultUtility(other, 'Extensions', { start: true });
            await button(other, 'Browse').click();
            await expect.poll(() => other.evaluate(() => (window as Window & { backupHistoryProbe?: object }).backupHistoryProbe))
                .toEqual(enumerate ? { opened: false, result: 'enumerated' } : { opened: true, result: 'AbortError' });
            await expect(button(other, 'Backup history')).toHaveCount(0);
            await expect(other.getByRole('heading', { name: 'Pro preview', exact: true })).toHaveCount(0);
        }
    } finally { await fresh.close(); }
});

test('a browser quota error gives recovery guidance and preserves the saved backup', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/next.html');
    await unlock(page);
    await openHistory(page);
    const retained = 6;
    for (let count = 1; count <= retained; ++count) await capture(page, count);
    await page.evaluate(() => {
        const add = IDBObjectStore.prototype.add;
        IDBObjectStore.prototype.add = function (...args: Parameters<IDBObjectStore['add']>) {
            if (this.name === 'encrypted-vaults') throw new DOMException('Disposable quota failure', 'QuotaExceededError');
            return add.apply(this, args);
        };
    });

    await button(page, 'Create backup').click();
    const alert = history(page).getByRole('alert');
    await expect(alert).toHaveText('Backup storage is full or this vault is too large. Download copies before removing any versions.');
    await expect(alert).toBeInViewport({ ratio: 1 });
    await expect(versions(page)).toHaveCount(retained);

    await page.reload();
    await openHistory(page, true);
    await expect(versions(page)).toHaveCount(retained);
    await versions(page).last().getByRole('button', { name: 'Recover', exact: true }).click();
    await recovery(page).getByLabel('Master password', { exact: true }).fill(password);
    await recovery(page).getByLabel('Key file', { exact: true }).setInputFiles(keyFile(key));
    await button(page, 'Verify backup').click();
    await expect(recovery(page)).toContainText('Backup verified.', { timeout: 30_000 });
    const saved = await downloadVerifiedBackup(page);
    const restored = await kdbx.Kdbx.load(Uint8Array.from(saved).buffer, new kdbx.Credentials(kdbx.ProtectedValue.fromString(password), key));
    expect(restored.groups[0].entries[0].fields.get('Title')).toBe('Original account');
    expect(restored.groups[0].entries[0].history).toHaveLength(1);
});

test('an aborted archive transaction keeps previous versions and changed bytes cannot be downloaded', async ({ page }) => {
    await page.goto('/next.html');
    await unlock(page);
    await openHistory(page);
    await capture(page, 1);
    await page.evaluate(() => {
        const add = IDBObjectStore.prototype.add;
        IDBObjectStore.prototype.add = function (...args: Parameters<IDBObjectStore['add']>) {
            const request = add.apply(this, args);
            if (this.name === 'encrypted-vaults') this.transaction.abort();
            return request;
        };
    });
    await button(page, 'Create backup').click();
    await expect(history(page).getByRole('alert')).toContainText('Could not access backup history.');
    await expect(versions(page)).toHaveCount(1);
    await page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open('backup-history');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction('encrypted-vaults', 'readwrite');
            const cursor = tx.objectStore('encrypted-vaults').openCursor();
            cursor.onsuccess = () => {
                const row = cursor.result;
                if (!row) return;
                const damaged = new Uint8Array(row.value as ArrayBuffer);
                damaged[0] ^= 1;
                row.update(damaged.buffer);
            };
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error);
        });
        db.close();
    });
    await button(page, 'Recover').click();
    await recovery(page).getByLabel('Master password', { exact: true }).fill(password);
    await recovery(page).getByLabel('Key file', { exact: true }).setInputFiles(keyFile(key));
    await button(page, 'Verify backup').click();
    await expect(recovery(page).getByRole('alert')).toContainText('These backup bytes are missing or damaged.');
    await expect(button(page, 'Download backup')).toHaveCount(0);
});
