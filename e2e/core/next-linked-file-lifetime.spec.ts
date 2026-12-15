import { test, expect, type Page } from '@playwright/test';
import * as kdbx from '../../modules/db/lib';
import { argon2 } from '../../modules/db/test/test-support/argon2';
import { mockLinkPicker } from './local-file-picker';
import { activateVaultUtility } from './vault-utilities';

test.skip(({ browserName }) => browserName !== 'chromium', 'Requires writable Chromium file handles.');

const name = 'Lifetime.kdbx';
const password = 'Disposable lifetime fixture';
const credentials = () => new kdbx.Credentials(kdbx.ProtectedValue.fromString(password));
const link = (page: Page) => page.getByRole('checkbox', { name: 'Link to local file' });

async function unlock(page: Page) {
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
    await expect(page.locator('.entry-row').filter({ hasText: 'Initial title' })).toBeVisible();
}

test.beforeEach(async ({ page }) => {
    kdbx.CryptoEngine.setArgon2Impl(argon2);
    const db = kdbx.Kdbx.create(credentials(), 'Lifetime');
    db.header.kdfParameters!.set('M', kdbx.VarDictionary.ValueType.UInt64, kdbx.Int64.from(32 * 1024));
    db.header.kdfParameters!.set('I', kdbx.VarDictionary.ValueType.UInt64, kdbx.Int64.from(2));
    db.createEntry(db.getDefaultGroup()).fields.set('Title', 'Initial title');
    await mockLinkPicker(page, name);
    await page.goto('/next.html');
    await page.locator('#open-file-input').setInputFiles({
        name, mimeType: 'application/octet-stream', buffer: Buffer.from(await db.save())
    });
    await unlock(page);
    await expect(page.locator('#sync-state')).toHaveText('Up to date');
});

// Hold only the selected operation. Keep the real OPFS stream, commit and post-write checks.
async function startLink(page: Page, stage: 'selection' | 'write' | 'committed') {
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    await page.exposeFunction('resumeLink', () => waiting);
    await page.evaluate(stage => {
        const pause = () => {
            document.body.dataset.linkPaused = stage;
            return (window as Window & { resumeLink?(): Promise<void> }).resumeLink!();
        };
        const proto = FileSystemFileHandle.prototype;
        if (stage === 'selection') {
            const getFile = proto.getFile;
            proto.getFile = async function () {
                proto.getFile = getFile;
                await pause();
                return getFile.call(this);
            };
        } else {
            const create = proto.createWritable;
            proto.createWritable = async function (options) {
                proto.createWritable = create;
                const writer = await create.call(this, options);
                if (stage === 'write') await pause();
                else {
                    const close = writer.close.bind(writer);
                    writer.close = async () => { await close(); await pause(); };
                }
                return writer;
            };
        }
    }, stage);
    await link(page).click();
    await expect(page.locator('body')).toHaveAttribute('data-link-paused', stage);
    return release;
}

async function diskTitle(page: Page) {
    const bytes = await page.evaluate(async name => {
        const handle = await (await navigator.storage.getDirectory()).getFileHandle(name);
        return Array.from(new Uint8Array(await (await handle.getFile()).arrayBuffer()));
    }, name);
    if (!bytes.length) return '';
    const db = await kdbx.Kdbx.load(Uint8Array.from(bytes).buffer, credentials());
    return db.getDefaultGroup().entries[0].fields.get('Title');
}

async function expectBusyLink(page: Page, description: string) {
    const checkbox = link(page);
    await expect(checkbox).toBeDisabled();
    await expect(checkbox).not.toBeChecked();
    await expect(checkbox).toHaveAttribute('aria-busy', 'true');
    await expect(checkbox).toHaveAccessibleDescription(description);
    await expect(checkbox.locator('..')).toHaveCSS('cursor', 'progress');
    await expect(page.locator('.vault-file-link__spinner').filter({ visible: true })).toBeVisible();
}

async function verifyLink(page: Page) {
    await expect(page.locator('.vault-row')).toContainText('Linked local file');
    expect(await diskTitle(page)).toBe('Initial title');
    await unlock(page);
    await expect(link(page)).toBeChecked();
    await page.locator('.entry-row').filter({ hasText: 'Initial title' }).click();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.locator('.entry-editor').getByLabel('Title', { exact: true }).fill('Later edit');
    await page.keyboard.press('Control+s');
    // Reading an OPFS File snapshot across a commit can raise NotReadableError.
    await expect(page.locator('.command-status')).toContainText('Saved.');
    await expect(page.locator('#sync-state')).toHaveText('Up to date');
    expect(await diskTitle(page)).toBe('Later edit');
}

test('unlock shows file selection in progress until a destination is ready', async ({ page }) => {
    await activateVaultUtility(page, 'Lock');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const release = await startLink(page, 'selection');
    try {
        await expectBusyLink(page, 'Selecting file…');
        await expect(page.locator('#unlock')).toBeDisabled();
        await expect(page.locator('.vault-file-link__spinner')).toHaveCSS('animation-name', 'none');
    } finally { release(); }
    await expect(link(page)).toBeEnabled();
    await expect(link(page)).toBeChecked();
    await expect(link(page)).toHaveAccessibleDescription(`After unlocking, save changes to ${name}.`);
    await expect(page.locator('.vault-file-link__spinner')).toHaveCount(0);
    expect(await diskTitle(page)).toBe('');
});

test('returning from Extensions after the first commit preserves the file association', async ({ page }) => {
    await activateVaultUtility(page, 'Extensions');
    await page.getByRole('button', { name: 'Linked local file', exact: true }).click();
    const release = await startLink(page, 'committed');
    try {
        await expectBusyLink(page, 'Linking file…');
        await page.getByRole('button', { name: 'Back to vault', exact: true }).click();
        await expect(page.locator('.entry-row')).toBeVisible();
        await expectBusyLink(page, 'Linking file…');
    } finally { release(); }
    await expect(link(page)).toBeChecked();
    await expect(link(page)).toBeEnabled();
    await expect(link(page)).toHaveAccessibleDescription(name);
    await page.reload();
    await verifyLink(page);
});

for (const stage of ['selection', 'write'] as const) {
    test(`locking during local file ${stage} hides the vault immediately and waits for the link`, async ({ page }) => {
        const release = await startLink(page, stage);
        try {
            await expectBusyLink(page, 'Linking file…');
            await activateVaultUtility(page, 'Lock');
            await expect(page.locator('.app-workspace[hidden][inert] .entry-row')).toHaveCount(1);
            await expect(page.getByRole('heading', { name: 'Securing your vaults' })).toBeVisible();
        } finally { release(); }
        await verifyLink(page);
    });
}

test('a permission failure during lock is reported after unlocking and can be retried', async ({ page }) => {
    const release = await startLink(page, 'selection');
    try {
        await activateVaultUtility(page, 'Lock');
        await page.evaluate(() => sessionStorage.setItem('linked-permission', 'denied'));
    } finally { release(); }
    await expect(page.locator('.vault-row')).toContainText('Browser storage');
    await unlock(page);
    await expect(page.getByRole('alert')).toContainText('Could not link the local file.');
    expect(await diskTitle(page)).toBe('');
    await page.evaluate(() => sessionStorage.removeItem('linked-permission'));
    await link(page).click();
    await expect(link(page)).toBeChecked();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await diskTitle(page)).toBe('Initial title');
});

test('a late writer cannot publish the link after lock recovery', async ({ page }) => {
    await page.clock.install();
    const release = await startLink(page, 'write');
    try {
        await activateVaultUtility(page, 'Lock');
        await expect(page.getByRole('heading', { name: 'Securing your vaults' })).toBeVisible();
        await page.clock.fastForward(16_000);
        const form = page.getByRole('form', { name: 'Verify database: Lifetime' });
        await form.getByLabel('Master password').fill(password);
        await form.getByRole('button', { name: 'Verify' }).click();
        await page.getByRole('button', { name: 'Return to unsaved changes' }).click();
        await expect(page.locator('.entry-row')).toBeVisible();
    } finally { release(); }
    await expect(link(page)).toBeEnabled();
    await expect(link(page)).not.toBeChecked();
    await expect(page.locator('.side__vault-location')).toHaveText('Browser storage');
    expect(await diskTitle(page)).toBe('');
});
