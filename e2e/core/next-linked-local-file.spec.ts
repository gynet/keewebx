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

const localFileLink = (page: Page) => page.getByRole('checkbox', { name: 'Link to local file' });

async function mockSavePicker(page: Page) {
    // Replace only the native dialog and permission decisions. Use real file
    // handles, structured-clone persistence and the browser's writable streams.
    await page.addInitScript(name => {
        Object.defineProperty(window, 'showSaveFilePicker', {
            configurable: true, value: async () => {
                if (sessionStorage.getItem('cancel-file-picker')) throw new DOMException('Canceled', 'AbortError');
                return (await navigator.storage.getDirectory()).getFileHandle(name, { create: true });
            }
        });
        Object.defineProperties(FileSystemFileHandle.prototype, {
            queryPermission: { configurable: true, value: async () => sessionStorage.getItem('linked-permission') || 'granted' },
            requestPermission: { configurable: true, value: async () => sessionStorage.getItem('linked-permission') || 'granted' }
        });
    }, name);
}

async function selectCopy(page: Page, initial: string) {
    await page.goto('/next.html');
    await page.locator('#open-file-input').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(initial, 'base64') });
    await expect(page.locator('#password')).toBeVisible();
}

async function openCopy(page: Page, initial: string) {
    await selectCopy(page, initial);
    await unlock(page);
    await expect(page.locator('.entry-row').filter({ hasText: originalTitle })).toBeVisible();
    await expect(page.locator('.side__vault-location')).toHaveText('Browser storage');
    await expect(page.locator('#sync-state')).toHaveText('Up to date');
}

async function openLinked(page: Page, initial: string) {
    await mockSavePicker(page);
    await openCopy(page, initial);
    await expect(localFileLink(page)).not.toBeChecked();
    await localFileLink(page).click();
    await expect(localFileLink(page)).toBeChecked();
    await expect(page.locator('.side__vault-location')).toHaveText('Linked local file');
}

async function editTitle(page: Page, title: string) {
    await page.locator('.entry-row').filter({ hasText: originalTitle }).click();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const editor = page.locator('.entry-editor');
    await editor.getByLabel('Title', { exact: true }).fill(title);
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
}

test('selecting a local file at unlock waits for valid credentials before writing', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Uses a writable Chromium file handle.');
    await mockSavePicker(page);
    await selectCopy(page, await createVault());
    const link = page.locator('.unlock-card').getByRole('checkbox', { name: 'Link to local file' });
    await expect(link).not.toBeChecked();
    await link.click();
    await expect(link).toBeChecked();
    await expect(link).toHaveAccessibleDescription(`After unlocking, save changes to ${name}.`);
    expect(await readDisk(page)).toBe('');
    await page.locator('#password').fill('incorrect');
    await page.locator('#unlock').click();
    await expect(page.locator('#unlock-error')).toHaveText('Wrong password');
    await expect(link).toBeChecked();
    expect(await readDisk(page)).toBe('');

    await unlock(page);
    await expect(page.locator('.side__vault-location')).toHaveText('Linked local file');
    expect((await decodeVault(await readDisk(page))).getDefaultGroup().entries[0].fields.get('Title')).toBe(originalTitle);
    await activateVaultUtility(page, 'Lock');
    await expect(page.locator('.unlock-card .card__sub')).toHaveText('Linked local file');
    await expect(link).toHaveCount(0);
});

test('a canceled unlock drops its destination and a write failure keeps the browser vault open', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Uses a writable Chromium file handle.');
    await mockSavePicker(page);
    await openCopy(page, await createVault());
    await activateVaultUtility(page, 'Lock');
    const link = page.locator('.unlock-card').getByRole('checkbox', { name: 'Link to local file' });
    await link.click();
    await expect(link).toBeChecked();
    await page.getByRole('button', { name: 'Cancel unlock', exact: true }).click();
    await page.locator('.vault-row').click();
    await expect(link).not.toBeChecked();
    expect(await readDisk(page)).toBe('');

    await link.click();
    await expect(link).toBeChecked();
    await page.evaluate(() => sessionStorage.setItem('linked-permission', 'denied'));
    await unlock(page);
    await expect(page.locator('.entry-row').filter({ hasText: originalTitle })).toBeVisible();
    await expect(page.locator('.side__vault-location')).toHaveText('Browser storage');
    await expect(page.getByRole('alert')).toContainText('Could not link the local file. Allow access to the linked file to continue.');
    expect(await readDisk(page)).toBe('');
});

test('linked local file auto-saves, reopens from a durable handle and can be forgotten without deleting the file', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Exercises Chromium writable handles with an in-origin file in place of the native picker.');
    const initial = await createVault();
    await openLinked(page, initial);
    await editTitle(page, 'Saved to disk');
    await expect.poll(async () => (await decodeVault(await readDisk(page))).getDefaultGroup().entries[0].fields.get('Title'))
        .toBe('Saved to disk');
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
    const linkedBytes = await readDisk(page);
    await page.evaluate(() => sessionStorage.setItem('linked-permission', 'denied'));
    await editTitle(page, 'Pending changes');
    const failure = page.getByRole('alert', { name: 'Linked file sync failed' });
    await expect(failure).toContainText('Allow access to the linked file to continue.');
    await expect(failure).toContainText('Waiting to save to the linked file.');
    expect(await readDisk(page)).toBe(linkedBytes);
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

test('unlinking keeps one browser vault and separates future changes from the disk file', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Uses a writable Chromium file handle.');
    const initial = await createVault();
    await openLinked(page, initial);
    const saved = await readDisk(page);
    await activateVaultUtility(page, 'Extensions');
    await page.getByRole('button', { name: 'Linked local file', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Linked local file', exact: true })).toBeVisible();
    await expect(localFileLink(page)).toBeChecked();
    await localFileLink(page).click();
    await expect(localFileLink(page)).not.toBeChecked();
    await page.getByRole('button', { name: 'Back to vault', exact: true }).click();
    await expect(page.locator('.side__vault-location')).toHaveText('Browser storage');
    await editTitle(page, 'Edited only in the browser');
    await expect(page.locator('#sync-state')).toHaveText('Up to date');
    expect(await readDisk(page)).toBe(saved);
    await activateVaultUtility(page, 'Lock');
    await page.reload();
    await expect(page.locator('.vault-row__where')).toHaveText(['Browser storage']);
    await unlock(page);
    await expect(page.locator('.entry-row').filter({ hasText: 'Edited only in the browser' })).toBeVisible();
});

test('the checkbox keeps the browser vault when the chosen file already contains data', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Uses a writable Chromium file handle.');
    await mockSavePicker(page);
    await openCopy(page, await createVault());
    const unrelated = await createVault('Existing disk entry');
    await writeDisk(page, unrelated);
    await localFileLink(page).click();
    await expect(page.getByRole('alert')).toContainText('Choose a new KDBX file. The selected file already contains data.');
    await expect(localFileLink(page)).not.toBeChecked();
    await expect(page.locator('.side__vault-location')).toHaveText('Browser storage');
    expect(await readDisk(page)).toBe(unrelated);
});

test('canceling the picker leaves the checkbox unchecked and ready to use again', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Uses a writable Chromium file handle.');
    await mockSavePicker(page);
    await openCopy(page, await createVault());
    await page.evaluate(() => sessionStorage.setItem('cancel-file-picker', 'true'));
    await localFileLink(page).click();
    await expect(localFileLink(page)).toBeEnabled();
    await expect(localFileLink(page)).not.toBeChecked();
    await expect(page.locator('.vault-file-link [role="alert"]')).toHaveCount(0);
    await page.evaluate(() => sessionStorage.removeItem('cancel-file-picker'));
    await localFileLink(page).click();
    await expect(localFileLink(page)).toBeChecked();
});

test('a newly created browser vault uses the same checkbox', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Uses a writable Chromium file handle.');
    await mockSavePicker(page);
    await page.goto('/next.html');
    await page.locator('#create-vault').click();
    await page.getByLabel('Vault name', { exact: true }).fill('Created in the browser');
    await page.getByLabel('Master password', { exact: true }).fill(password);
    await page.getByLabel('Confirm password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Create vault', exact: true }).click();
    await expect(page.locator('#sync-state')).toHaveText('Up to date');
    await localFileLink(page).click();
    await expect(localFileLink(page)).toBeChecked();
    expect((await decodeVault(await readDisk(page))).getDefaultGroup().name).toBe('Created in the browser');
});

test('a browser without writable file handles keeps the browser storage workflow', async ({ page, browserName }) => {
    if (browserName === 'chromium') await page.addInitScript(() => {
        Object.defineProperty(FileSystemFileHandle.prototype, 'createWritable', { configurable: true, value: undefined });
    });
    await selectCopy(page, await createVault());
    await expect(localFileLink(page)).toHaveCount(0);
    await unlock(page);
    await expect(page.locator('.side__vault-location')).toHaveText('Browser storage');
    await expect(localFileLink(page)).toHaveCount(0);
});
