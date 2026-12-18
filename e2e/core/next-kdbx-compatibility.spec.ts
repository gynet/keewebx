import { test, expect, type Page } from '@playwright/test';
import { Credentials, CryptoEngine, Kdbx, ProtectedValue } from '../../core/db/lib';
import { mockLinkPicker } from './local-file-picker';
import { revisionFixture } from './revision-fixture';
import { argon2 } from '../../core/db/test/test-support/argon2';

const credentials = () => new Credentials(ProtectedValue.fromString('compatibility fixture'));

async function oldFile() {
    CryptoEngine.setArgon2Impl(argon2);
    const db = Kdbx.create(credentials(), 'Archive');
    const group = db.createGroup(db.getDefaultGroup(), 'Nested');
    const entry = db.createEntry(group);
    entry.fields.set('Title', 'Archive entry');
    entry.fields.set('Password', ProtectedValue.fromString('synthetic protected value'));
    entry.pushHistory();
    const build = db.buildXml.bind(db);
    db.buildXml = ctx => {
        build(ctx);
        for (const tag of ['EnableSearching', 'UsageCount']) {
            const fields = db.xml!.getElementsByTagName(tag);
            fields[fields.length - 1].textContent = '';
        }
    };
    return Buffer.from(await db.save());
}

async function unlock(page: Page) {
    await page.locator('#password').fill('compatibility fixture');
    await page.locator('#unlock').click();
    await expect(page.locator('.entry-row').first()).toBeVisible({ timeout: 20000 });
}

test('old KDBX opens without an edit and an explicit save repairs the stored copy', async ({ page }) => {
    const bytes = await oldFile();
    await page.goto('/next.html');
    await page.locator('#open-file-input').setInputFiles({ name: 'Archive.kdbx', mimeType: 'application/octet-stream', buffer: bytes });
    await unlock(page);
    const notice = page.getByRole('region', { name: 'KDBX compatibility' });
    await expect(notice).toBeVisible();
    await expect(notice).not.toContainText('synthetic protected value');
    await notice.locator('summary').click();
    await expect(notice).toContainText('EnableSearching');
    await expect(notice).toContainText('UsageCount');
    await expect(page.locator('#sync-state')).toHaveText('Up to date');
    await notice.getByRole('button', { name: 'Dismiss' }).click();
    await expect(notice).toHaveCount(0);
    await page.reload();
    await unlock(page);
    await notice.getByRole('button', { name: 'Save in browser' }).click();
    await expect(notice).toHaveCount(0);
    await expect(page.locator('#sync-state')).toHaveText('Up to date');
    await page.reload();
    await unlock(page);
    await expect(notice).toHaveCount(0);
    await page.locator('#open-settings').click();
    await page.getByRole('tab', { name: 'Database', exact: true }).click();
    const pending = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download KDBX', exact: true }).click();
    const stream = await (await pending).createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const db = await Kdbx.load(new Uint8Array(Buffer.concat(chunks)).buffer, credentials(), { preserveXml: true });
    const entry = db.getDefaultGroup().allEntries().next().value!;
    expect((entry.fields.get('Password') as ProtectedValue).getText()).toBe('synthetic protected value');
    expect(entry.history[0].times.usageCount).toBe(0);
    expect(entry.parentGroup!.enableSearching).toBeNull();
});

async function prepareOldLink(page: Page) {
    const name = 'Archive.kdbx';
    const original = await oldFile();
    await mockLinkPicker(page, name);
    await page.goto('/next.html');
    await page.locator('#open-file-input').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: original });
    await page.evaluate(async ({ name, bytes }) => {
        const handle = await (await navigator.storage.getDirectory()).getFileHandle(name, { create: true });
        const writer = await handle.createWritable();
        await writer.write(Uint8Array.from(bytes));
        await writer.close();
    }, { name, bytes: Array.from(original) });
    const disk = async () => Buffer.from(await page.evaluate(async name => {
        const handle = await (await navigator.storage.getDirectory()).getFileHandle(name);
        return Array.from(new Uint8Array(await (await handle.getFile()).arrayBuffer()));
    }, name));
    return { original, disk };
}

test('linking an old original waits for an explicit repair before writing', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Requires a writable file handle.');
    const { original, disk } = await prepareOldLink(page);
    await page.getByRole('checkbox', { name: 'Link to local file' }).click();
    await unlock(page);
    await expect(page.locator('.side__vault-location')).toHaveText('Linked local file');
    const notice = page.getByRole('region', { name: 'KDBX compatibility' });
    await expect(notice).toBeVisible();
    expect((await disk()).equals(original)).toBe(true);
    await notice.getByRole('button', { name: 'Save to linked file' }).click();
    await expect(notice).toHaveCount(0);
    const db = await Kdbx.load(Uint8Array.from(await disk()).buffer, credentials(), { preserveXml: true });
    expect(Array.from(db.xml!.getElementsByTagName('EnableSearching')).at(-1)?.textContent).toBe('null');
    expect(Array.from(db.xml!.getElementsByTagName('UsageCount')).at(-1)?.textContent).toBe('0');
    await page.reload();
    await unlock(page);
    await expect(notice).toHaveCount(0);
});

test.describe('concurrent browser saves', () => {
    // Keep the app shell from intercepting the other tab's storage fixture.
    test.use({ serviceWorkers: 'block' });

    test('linking an unrepaired original preserves a newer browser copy and the repair notice',
        async ({ page, context, browserName }) => {
            test.skip(browserName !== 'chromium', 'Requires a writable file handle.');
            const { original, disk } = await prepareOldLink(page);
            await unlock(page);
            const notice = page.getByRole('region', { name: 'KDBX compatibility' });
            await expect(notice).toBeVisible();
            await expect(page.locator('#sync-state')).toHaveText('Up to date');

            const updated = await Kdbx.load(Uint8Array.from(original).buffer, credentials());
            const entry = updated.getDefaultGroup().allEntries().next().value!;
            entry.fields.set('Title', 'Saved in another tab');
            const replacement = Buffer.from(await updated.save());
            const writer = await context.newPage();
            await revisionFixture('storage', new URL(page.url()).origin)(writer);
            const { id, previous } = await writer.evaluate(async data => {
                const cache = await window.revisionTest.open('FilesCache');
                try {
                    const ids = (await cache.keys()).filter((key): key is string => typeof key === 'string');
                    if (ids.length !== 1) throw Error('expected one synthetic file');
                    const [id] = ids;
                    const [bytes] = await cache.values(IDBKeyRange.only(id));
                    if (!(bytes instanceof ArrayBuffer)) throw Error('missing browser copy');
                    await cache.edit(store => store.put(Uint8Array.from(data).buffer, id));
                    return { id, previous: Array.from(new Uint8Array(bytes)) };
                } finally { cache.db.close(); }
            }, Array.from(replacement));
            expect(Buffer.from(previous).equals(original)).toBe(true);

            await page.bringToFront();
            const link = page.getByRole('checkbox', { name: 'Link to local file' });
            await link.click();
            await expect(page.locator('.vault-file-link [role="alert"]')).toHaveText(
                'The browser copy changed. Reopen this vault before changing the linked file.');
            await expect(link).not.toBeChecked();
            await expect(notice).toBeVisible();
            expect((await disk()).equals(original)).toBe(true);
            const saved = await writer.evaluate(async id => {
                const cache = await window.revisionTest.open('FilesCache');
                try {
                    const [bytes] = await cache.values(IDBKeyRange.only(id));
                    if (!(bytes instanceof ArrayBuffer)) throw Error('missing browser copy after linking');
                    return Array.from(new Uint8Array(bytes));
                } finally { cache.db.close(); }
            }, id);
            expect(Buffer.from(saved).equals(replacement)).toBe(true);
            await writer.close();
            await page.reload();
            await unlock(page);
            await expect(page.locator('.entry-row').filter({ hasText: 'Saved in another tab' })).toBeVisible();
        });
});
