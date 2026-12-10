import { test, expect, type Page } from '@playwright/test';
import * as kdbx from '../../modules/db/lib';
import { argon2 } from '../../modules/db/test/test-support/argon2';
import { activateVaultUtility } from './vault-utilities';

const name = 'Linked.kdbx';
const password = 'Disposable linked vault password';
const originalTitle = 'Original entry';
const credentials = () => new kdbx.Credentials(kdbx.ProtectedValue.fromString(password));

async function createVault(title = originalTitle) {
    kdbx.CryptoEngine.setArgon2Impl(argon2);
    const db = kdbx.Kdbx.create(credentials(), 'Linked vault');
    db.header.kdfParameters!.set('M', kdbx.VarDictionary.ValueType.UInt64, kdbx.Int64.from(32 * 1024));
    db.header.kdfParameters!.set('I', kdbx.VarDictionary.ValueType.UInt64, kdbx.Int64.from(2));
    db.createEntry(db.getDefaultGroup()).fields.set('Title', title);
    return Buffer.from(await db.save()).toString('base64');
}

async function unlock(page: Page) {
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
}

async function writeDisk(page: Page, bytes: string) {
    await page.evaluate(async ({ base64, name }) => {
        const target = await (await navigator.storage.getDirectory()).getFileHandle(name, { create: true });
        const writer = await target.createWritable();
        await writer.write(Uint8Array.from(atob(base64), ch => ch.charCodeAt(0)));
        await writer.close();
    }, { base64: bytes, name });
}

async function readDisk(page: Page) {
    const data = await page.evaluate(async name => {
        const target = await (await navigator.storage.getDirectory()).getFileHandle(name);
        return Array.from(new Uint8Array(await (await target.getFile()).arrayBuffer()));
    }, name);
    return Buffer.from(data).toString('base64');
}

async function decodeVault(base64: string) {
    return kdbx.Kdbx.load(Uint8Array.from(Buffer.from(base64, 'base64')).buffer, credentials());
}

async function openLinked(page: Page, initial: string) {
    // Replace only the native dialog and permission decisions. Use real file
    // handles, structured-clone persistence and the browser's writable streams.
    await page.addInitScript(name => {
        Object.defineProperty(window, 'showOpenFilePicker', {
            configurable: true, value: async () => [await (await navigator.storage.getDirectory()).getFileHandle(name)]
        });
        Object.defineProperties(FileSystemFileHandle.prototype, {
            queryPermission: { configurable: true, value: async () => sessionStorage.getItem('linked-permission') || 'granted' },
            requestPermission: { configurable: true, value: async () => sessionStorage.getItem('linked-permission') || 'granted' }
        });
    }, name);
    await page.goto('/next.html');
    await writeDisk(page, initial);
    await page.getByRole('button', { name: 'Link a local file', exact: true }).click();
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
    await unlock(page);
    await expect(page.locator('.entry-row').filter({ hasText: originalTitle })).toBeVisible();
}

async function editTitle(page: Page, title: string) {
    await page.locator('.entry-row').filter({ hasText: originalTitle }).click();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const editor = page.locator('.entry-editor');
    await editor.getByLabel('Title', { exact: true }).fill(title);
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
}

test('linked local file auto-saves, reopens from a durable handle and can be forgotten without deleting the file', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Exercises Chromium writable handles with an in-origin file in place of the native picker.');
    const initial = await createVault();
    await openLinked(page, initial);
    await editTitle(page, 'Saved to disk');
    await expect.poll(() => readDisk(page)).not.toBe(initial);
    expect((await decodeVault(await readDisk(page))).getDefaultGroup().entries[0].fields.get('Title')).toBe('Saved to disk');
    await expect(page.locator('#sync-state')).toHaveText('Up to date');
    await expect(page.locator('.side__vault-location')).toHaveText('Linked local file');

    await page.evaluate(() => sessionStorage.setItem('linked-permission', 'denied'));
    await page.reload();
    await expect(page.locator('.vault-row')).toContainText('Linked local file');
    await unlock(page);
    await expect(page.locator('#unlock-error')).toHaveText('Allow access to the linked file to continue.');
    await page.evaluate(() => sessionStorage.removeItem('linked-permission'));
    await unlock(page);
    await expect(page.locator('.entry-row').filter({ hasText: 'Saved to disk' })).toBeVisible();
    await activateVaultUtility(page, 'Lock');
    await expect(page.locator('#password')).toBeVisible();
    const saved = await readDisk(page);
    await page.locator('.vault-row-wrap').hover();
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: `Remove ${name} from this browser` }).click();
    await expect(page.locator('.vault-row')).toHaveCount(0);
    expect(await readDisk(page)).toBe(saved);
});

test('concurrent external edits leave the original intact until the user merges the same vault', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Exercises Chromium writable handles with an in-origin file in place of the native picker.');
    const initial = await createVault();
    await openLinked(page, initial);
    const external = await decodeVault(initial);
    external.createEntry(external.getDefaultGroup()).fields.set('Title', 'Added outside KeeWebX');
    const changed = Buffer.from(await external.save()).toString('base64');
    await writeDisk(page, changed);
    // Hold the changed file open between the foreground stat and the merge.
    let releaseRead!: () => void;
    const pendingRead = new Promise<void>(resolve => { releaseRead = resolve; });
    await page.exposeFunction('waitForLinkedFileEdit', () => pendingRead);
    await page.evaluate(() => {
        const prototype = FileSystemFileHandle.prototype;
        const getFile = prototype.getFile;
        let reads = 0;
        prototype.getFile = async function () {
            if (++reads === 2) {
                prototype.getFile = getFile;
                document.body.dataset.waitingForLinkedRead = 'true';
                await (window as Window & { waitForLinkedFileEdit?: () => Promise<void> }).waitForLinkedFileEdit?.();
            }
            return getFile.call(this);
        };
        window.dispatchEvent(new Event('focus'));
    });
    await expect(page.locator('body')).toHaveAttribute('data-waiting-for-linked-read', 'true');
    await editTitle(page, 'Edited inside KeeWebX');
    releaseRead();

    const conflict = page.getByRole('alert', { name: 'Linked file sync failed' });
    await expect(conflict).toContainText('The linked file changed outside KeeWebX.');
    expect(await readDisk(page)).toBe(changed);
    await conflict.getByRole('button', { name: 'Merge file changes' }).click();
    await expect(page.locator('#sync-state')).toHaveText('Up to date');
    await expect(conflict).toHaveCount(0);
    const merged = await decodeVault(await readDisk(page));
    expect(merged.getDefaultGroup().entries.map(entry => entry.fields.get('Title')).sort())
        .toEqual(['Added outside KeeWebX', 'Edited inside KeeWebX']);
    merged.createEntry(merged.getDefaultGroup()).fields.set('Title', 'Added after merge');
    const newer = Buffer.from(await merged.save()).toString('base64');
    await writeDisk(page, newer);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.locator('.entry-row').filter({ hasText: 'Added after merge' })).toBeVisible();
    expect(await readDisk(page)).toBe(newer);

    const unrelated = await createVault('Different database');
    await writeDisk(page, unrelated);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(conflict).toContainText('The linked file now contains a different database.');
    await expect(page.locator('.entry-row').filter({ hasText: 'Edited inside KeeWebX' })).toBeVisible();
    expect(await readDisk(page)).toBe(unrelated);
});

test('a permission loss leaves an encrypted copy that can reopen and finish syncing', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Exercises Chromium writable handles with an in-origin file in place of the native picker.');
    const initial = await createVault();
    await openLinked(page, initial);
    await page.evaluate(() => sessionStorage.setItem('linked-permission', 'denied'));
    await editTitle(page, 'Pending changes');
    const failure = page.getByRole('alert', { name: 'Linked file sync failed' });
    await expect(failure).toContainText('Allow access to the linked file to continue.');
    await expect(failure).toContainText('Waiting to save to the linked file.');
    expect(await readDisk(page)).toBe(initial);
    await activateVaultUtility(page, 'Lock');
    await expect(page.getByText('Unlock to recover changes waiting to be saved to the linked file.')).toBeVisible();
    await page.reload();
    await unlock(page);
    await expect(page.locator('.entry-row').filter({ hasText: 'Pending changes' })).toBeVisible();
    await expect(failure.getByRole('button', { name: 'Allow file access' })).toBeVisible();
    await page.evaluate(() => sessionStorage.removeItem('linked-permission'));
    await failure.getByRole('button', { name: 'Allow file access' }).click();
    await expect(page.locator('#sync-state')).toHaveText('Up to date');
    expect((await decodeVault(await readDisk(page))).getDefaultGroup().entries[0].fields.get('Title')).toBe('Pending changes');
});

test('the copy action keeps the same file independent of an existing link', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Uses the Chromium file handle to verify that importing a copy leaves it untouched.');
    const initial = await createVault();
    await openLinked(page, initial);
    await activateVaultUtility(page, 'Lock');
    await expect(page.locator('.vault-row')).toContainText('Linked local file');
    const options = page.getByRole('button', { name: 'Local file options' });
    const copy = page.getByRole('button', { name: 'Import a copy' });
    await expect(copy).toBeHidden();
    await options.click();
    await expect(copy).toBeVisible();
    const link = page.getByRole('button', { name: 'Link a local file', exact: true });
    expect((await link.locator('.add-row__icon').boundingBox())?.x)
        .toBe((await copy.locator('.add-row__icon').boundingBox())?.x);
    expect((await link.boundingBox())?.height).toBe((await options.boundingBox())?.height);
    await copy.focus();
    await page.keyboard.press('Escape');
    await expect(options).toBeFocused();
    await expect(copy).toBeHidden();
    await options.click();
    const chooser = page.waitForEvent('filechooser');
    await copy.click();
    await (await chooser).setFiles({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(initial, 'base64') });
    await expect(page.locator('.unlock-card .card__sub')).toHaveText('Browser copy');
    await unlock(page);
    await expect(page.locator('.side__vault-location')).toHaveText('Browser storage');
    await editTitle(page, 'Edited only in the browser');
    await expect(page.locator('#sync-state')).toHaveText('Up to date');
    expect(await readDisk(page)).toBe(initial);
    await activateVaultUtility(page, 'Lock');
    await expect(page.locator('.vault-row__where')).toHaveText(['Browser storage', 'Linked local file']);
});

test('a browser without writable file handles offers direct import', async ({ page, browserName }) => {
    if (browserName === 'chromium') await page.addInitScript(() => {
        Object.defineProperty(FileSystemFileHandle.prototype, 'createWritable', { configurable: true, value: undefined });
    });
    await page.goto('/next.html');
    await expect(page.getByRole('button', { name: 'Import a copy', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Local file options' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Link a local file', exact: true })).toHaveCount(0);
});
