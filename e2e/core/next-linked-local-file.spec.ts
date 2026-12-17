import { test, expect, type Page } from '@playwright/test';
import * as kdbx from '../../core/db/lib';
import { argon2 } from '../../core/db/test/test-support/argon2';
import { activateVaultUtility } from './vault-utilities';
import { mockLinkPicker } from './local-file-picker';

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
    await mockLinkPicker(page, name);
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
    await mockLinkPicker(page, name);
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

test('linking the original leaves it intact until unlock and offers its existing link on re-import', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Requires writable file handles.');
    await mockLinkPicker(page, name);
    const initial = await createVault();
    await selectCopy(page, initial);
    await writeDisk(page, initial);
    await localFileLink(page).click();
    await expect(localFileLink(page)).toBeChecked();
    await page.locator('#password').fill('incorrect');
    await page.locator('#unlock').click();
    await expect(page.locator('#unlock-error')).toHaveText('Wrong password');
    expect(await readDisk(page)).toBe(initial);
    await unlock(page);
    await expect(page.locator('.side__vault-location')).toHaveText('Linked local file');
    await expect(localFileLink(page)).toHaveAccessibleDescription(name);
    await editTitle(page, 'Updated on disk');
    await expect(page.locator('#sync-state')).toHaveText('Up to date');
    const saved = await readDisk(page);
    expect((await decodeVault(saved)).getDefaultGroup().entries[0].fields.get('Title')).toBe('Updated on disk');

    await activateVaultUtility(page, 'Lock');
    await expect(page.locator('#password')).toBeVisible();
    await selectCopy(page, saved);
    await page.getByRole('button', { name: 'Open linked vault' }).click();
    await expect(page.locator('.unlock-card .card__sub')).toHaveText('Linked local file');
    await expect(page.locator('.vault-row')).toHaveCount(1);
    await unlock(page);
    await expect(page.locator('.entry-row').filter({ hasText: 'Updated on disk' })).toBeVisible();
});

test.describe(() => {
    // The root offline worker can intercept /nested/ before the page route sees it.
    test.use({ serviceWorkers: 'block' });

    test('a second deployment sharing browser storage waits and reopens the latest file link', async ({ page, context, browserName }) => {
        test.skip(browserName !== 'chromium', 'Requires writable file handles.');
        await mockLinkPicker(page, name);
        await openCopy(page, await createVault());

        // Serve the same build under a second path, with the same storage namespace.
        const other = await context.newPage();
        await mockLinkPicker(other, name);
        await other.route('**/nested/**', async route => {
            const url = new URL(route.request().url());
            url.pathname = url.pathname.slice('/nested'.length);
            await route.fulfill({ response: await route.fetch({ url: url.href }) });
        });
        await other.goto('/nested/next.html');
        await expect(other.locator('html')).toHaveAttribute('data-app-instance', 'secondary');
        await expect(other.locator('#open-file-input')).toHaveCount(0);
        await localFileLink(page).click();
        await expect(page.locator('.side__vault-location')).toHaveText('Linked local file');
        await expect(localFileLink(page)).toBeEnabled();
        await expect(localFileLink(page)).toHaveAccessibleDescription(name);

        // Keep the waiting tab eligible for the Web Lock before releasing its owner.
        await other.bringToFront();
        await page.close();
        await expect(other.locator('html')).toHaveAttribute('data-app-instance', 'primary');
        await expect(other.locator('.unlock-card .card__sub')).toHaveText('Linked local file');
        await unlock(other);
        await editTitle(other, 'Edited after handoff');
        await expect(other.locator('#sync-state')).toHaveText('Up to date');
        const db = await decodeVault(await readDisk(other));
        expect(db.getDefaultGroup().entries[0].fields.get('Title')).toBe('Edited after handoff');
    });
});

test('a disk edit between selection and unlock is never overwritten', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Requires writable file handles.');
    const initial = await createVault();
    await mockLinkPicker(page, name);
    await selectCopy(page, initial);
    await writeDisk(page, initial);
    await localFileLink(page).click();
    await expect(localFileLink(page)).toBeChecked();
    const external = await decodeVault(initial);
    external.getDefaultGroup().entries[0].fields.set('Title', 'Changed externally');
    const edited = Buffer.from(await external.save()).toString('base64');
    await writeDisk(page, edited);
    await unlock(page);
    await expect(page.getByRole('alert')).toContainText('The linked file changed outside KeeWebX.');
    await expect(page.locator('.side__vault-location')).toHaveText('Browser storage');
    expect(await readDisk(page)).toBe(edited);
});

test('a new KDBX download can be linked and updated in place', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Requires writable file handles.');
    await mockLinkPicker(page, name);
    await openCopy(page, await createVault());
    await activateVaultUtility(page, 'Settings');
    await page.getByRole('tab', { name: 'Database', exact: true }).click();
    const pending = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download KDBX', exact: true }).click();
    const bytes: Buffer[] = [];
    for await (const chunk of await (await pending).createReadStream()) bytes.push(Buffer.from(chunk));
    await writeDisk(page, Buffer.concat(bytes).toString('base64'));
    await page.getByRole('button', { name: 'Back to vault', exact: true }).click();
    await localFileLink(page).click();
    await expect(localFileLink(page)).toBeChecked();
    await editTitle(page, 'Saved to download');
    await expect(page.locator('#sync-state')).toHaveText('Up to date');
    expect((await decodeVault(await readDisk(page))).getDefaultGroup().entries[0].fields.get('Title')).toBe('Saved to download');
});

test('a canceled unlock drops its destination and a write failure keeps the browser vault open', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Uses a writable Chromium file handle.');
    await mockLinkPicker(page, name);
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

for (const fault of ['unchanged', 'truncated'] as const) {
    test(`save verification rejects a file left ${fault} after close`, async ({ page, browserName }) => {
        test.skip(browserName !== 'chromium', 'Requires writable file handles.');
        await openLinked(page, await createVault());
        const before = await readDisk(page);
        await page.evaluate(fault => {
            const prototype = FileSystemWritableFileStream.prototype;
            const close = prototype.close;
            prototype.close = async function () {
                prototype.close = close;
                if (fault === 'unchanged') return this.abort();
                await this.truncate(3);
                await close.call(this);
            };
        }, fault);
        await editTitle(page, 'Pending changes');
        const failure = page.getByRole('alert', { name: 'Linked file sync failed' });
        await expect(failure).toContainText('The linked file changed during saving.');
        await expect(failure).toContainText('The current vault is saved in this browser as an encrypted copy.');
        await expect(page.locator('#sync-state')).not.toHaveText('Up to date');
        const disk = await readDisk(page);
        await expect(failure).toContainText('You can download an encrypted backup in Database settings.');
        if (fault === 'unchanged') {
            expect(disk).toBe(before);
            await failure.getByRole('button', { name: 'Retry sync' }).click();
            await expect(page.locator('#sync-state')).toHaveText('Up to date');
            expect((await decodeVault(await readDisk(page))).getDefaultGroup().entries[0].fields.get('Title')).toBe('Pending changes');
        } else {
            expect(Buffer.from(disk, 'base64')).toHaveLength(3);
        }

        await page.reload();
        await unlock(page);
        await expect(page.locator('.entry-row').filter({ hasText: 'Pending changes' })).toBeVisible();
    });
}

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
    // Unlinking can finish before the next Playwright round trip.
    await localFileLink(page).evaluate(input => {
        const observer = new MutationObserver(() => {
            if (input.getAttribute('aria-busy') !== 'true') return;
            const status = document.getElementById(input.getAttribute('aria-describedby')!);
            if (input.matches(':disabled:checked')) document.body.dataset.unlinkStatus = status?.textContent;
            observer.disconnect();
        });
        observer.observe(input, { attributes: true, attributeFilter: ['aria-busy'] });
    });
    await localFileLink(page).click();
    await expect(localFileLink(page)).not.toBeChecked();
    await expect(localFileLink(page)).toBeEnabled();
    await expect(page.locator('body')).toHaveAttribute('data-unlink-status', 'Unlinking file…');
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

test('relinking the same file accepts the latest verified write and resumes saving', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Uses a writable Chromium file handle.');
    const initial = await createVault();
    await mockLinkPicker(page, name);
    await openCopy(page, initial);
    await writeDisk(page, initial);
    const link = localFileLink(page);
    await link.click();
    await expect(link).toBeChecked();
    const firstWrite = await readDisk(page);
    expect(firstWrite).not.toBe(initial);
    await link.click();
    await expect(link).not.toBeChecked();
    expect(await readDisk(page)).toBe(firstWrite);
    // Restoring the original is an external change, even for the same UUID.
    await writeDisk(page, initial);
    await link.click();
    await expect(page.getByRole('alert')).toContainText('This file does not match');
    expect(await readDisk(page)).toBe(initial);
    await writeDisk(page, firstWrite);
    await link.click();
    await expect(link).toBeChecked();
    await editTitle(page, 'Saved after relinking');
    await expect(page.locator('#sync-state')).toHaveText('Up to date');
    const latest = await readDisk(page);
    expect((await decodeVault(latest)).getDefaultGroup().entries[0].fields.get('Title')).toBe('Saved after relinking');
    await link.click();
    await expect(link).not.toBeChecked();
    await page.reload();
    await unlock(page);
    await expect(link).not.toBeChecked();
    await link.click();
    await expect(link).toBeChecked();
    expect((await decodeVault(await readDisk(page))).getDefaultGroup().entries[0].fields.get('Title')).toBe('Saved after relinking');
});

test('relinking rejects an external edit of the same vault and allows retry with the verified file', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Uses a writable Chromium file handle.');
    await openLinked(page, await createVault());
    const link = localFileLink(page);
    const lastWrite = await readDisk(page);
    await link.click();
    await expect(link).not.toBeChecked();
    await editTitle(page, 'Browser edit');
    await expect(page.locator('#sync-state')).toHaveText('Up to date');
    const external = await decodeVault(lastWrite);
    external.getDefaultGroup().entries[0].fields.set('Title', 'External edit');
    const changed = Buffer.from(await external.save()).toString('base64');
    await writeDisk(page, changed);
    await link.click();
    await expect(page.getByRole('alert')).toContainText('This file does not match');
    await expect(link).not.toBeChecked();
    await expect(link).toBeEnabled();
    expect(await readDisk(page)).toBe(changed);
    await writeDisk(page, lastWrite);
    await link.click();
    await expect(link).toBeChecked();
    expect((await decodeVault(await readDisk(page))).getDefaultGroup().entries[0].fields.get('Title')).toBe('Browser edit');
});

test('a different encrypted vault cannot become the destination even when the name matches', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Uses a writable Chromium file handle.');
    await mockLinkPicker(page, name);
    await openCopy(page, await createVault());
    const unrelated = await createVault('Existing disk entry');
    await writeDisk(page, unrelated);
    await localFileLink(page).click();
    await expect(page.getByRole('alert')).toContainText('This file does not match the vault you opened.');
    await expect(localFileLink(page)).toBeEnabled();
    await expect(page.locator('.vault-file-link__spinner')).toHaveCount(0);
    await expect(localFileLink(page)).not.toBeChecked();
    await expect(page.locator('.side__vault-location')).toHaveText('Browser storage');
    expect(await readDisk(page)).toBe(unrelated);
});

test('canceling the picker leaves the checkbox unchecked and ready to use again', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Uses a writable Chromium file handle.');
    await mockLinkPicker(page, name);
    await openCopy(page, await createVault());
    await page.evaluate(() => sessionStorage.setItem('cancel-file-picker', 'true'));
    await localFileLink(page).click();
    await expect(localFileLink(page)).toBeEnabled();
    await expect(page.locator('.vault-file-link__spinner')).toHaveCount(0);
    await expect(localFileLink(page).locator('..')).toHaveCSS('cursor', 'pointer');
    await expect(localFileLink(page)).not.toBeChecked();
    await expect(page.locator('.vault-file-link [role="alert"]')).toHaveCount(0);
    await page.evaluate(() => sessionStorage.removeItem('cancel-file-picker'));
    await localFileLink(page).click();
    await expect(localFileLink(page)).toBeChecked();
});

test('a newly created browser vault uses the same checkbox', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Uses a writable Chromium file handle.');
    await mockLinkPicker(page, name);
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
