import { activateVaultUtility } from './vault-utilities';
import { test, expect, type Page, type Locator } from '@playwright/test';
import * as kdbx from '../../modules/db/lib';
import { argon2 } from '../../modules/db/test/test-support/argon2';

const password = 'Disposable settings tabs password';
const title = 'Keep this tab-switch record';
const secret = 'Preserved tab-switch secret';
const categories = [
    ['appearance', 'Appearance'], ['security', 'Security'], ['saving', 'Saving and content'],
    ['database', 'Database']
] as const;
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });
const activate = (element: Locator, touch: boolean) => touch ? element.tap() : element.click();

async function chooseVault(page: Page) {
    kdbx.CryptoEngine.setArgon2Impl(argon2);
    const db = kdbx.Kdbx.create(new kdbx.Credentials(kdbx.ProtectedValue.fromString(password)), 'Tabs fixture');
    db.header.kdfParameters!.set('M', kdbx.VarDictionary.ValueType.UInt64, kdbx.Int64.from(32 * 1024));
    db.header.kdfParameters!.set('I', kdbx.VarDictionary.ValueType.UInt64, kdbx.Int64.from(2));
    const entry = db.createEntry(db.getDefaultGroup());
    entry.fields.set('Title', title);
    entry.fields.set('Password', kdbx.ProtectedValue.fromString(secret));
    await page.goto('/next.html');
    await page.locator('#open-file-input').setInputFiles({ name: 'tabs.kdbx', mimeType: 'application/octet-stream', buffer: Buffer.from(await db.save()) });
    return entry.uuid.id;
}

async function open(page: Page) {
    const id = await chooseVault(page);
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
    await expect(page.locator('.entry-row').filter({ hasText: title })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('#sync-state')).toHaveText('Up to date', { timeout: 30_000 });
    return id;
}

for (const mobile of [false, true]) test.describe(mobile ? 'Settings tabs at 320px' : 'Settings tabs on desktop', () => {
    test.use({ viewport: mobile ? { width: 320, height: 568 } : { width: 1280, height: 800 }, hasTouch: mobile });

    test('visible categories support pointer and roving keyboard navigation with one active panel', async ({ page }) => {
        await open(page);
        await activateVaultUtility(page, 'Settings', { touch: mobile });
        await expect(tab(page, 'Appearance')).toHaveAttribute('aria-selected', 'true');
        await expect(page.getByRole('combobox', { name: 'Theme', exact: true })).toBeVisible();
        await expect(page.getByRole('tablist', { name: 'Settings categories', exact: true })).toBeVisible();
        await expect(page.getByRole('tab')).toHaveCount(categories.length);
        for (const [id, name] of categories) {
            await activate(tab(page, name), mobile);
            await expect(tab(page, name)).toHaveAttribute('id', `settings-tab-${id}`);
            await expect(tab(page, name)).toHaveAttribute('aria-controls', `settings-panel-${id}`);
            await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true');
            await expect(tab(page, name)).toHaveAttribute('tabindex', '0');
            await expect(page.getByRole('tab', { selected: true })).toHaveCount(1);
            await expect(page.getByRole('tabpanel')).toHaveCount(1);
            await expect(page.getByRole('tabpanel', { name, exact: true })).toBeVisible();
            for (const [, other] of categories.filter(([, label]) => label !== name)) {
                await expect(tab(page, other)).toHaveAttribute('tabindex', '-1');
                await expect(page.getByRole('tabpanel', { name: other, exact: true, includeHidden: true })).toBeHidden();
            }
        }
        await tab(page, 'Database').focus();
        for (const [key, name] of [
            ['Home', 'Appearance'], ['ArrowRight', 'Security'], ['End', 'Database'],
            ['ArrowRight', 'Appearance'], ['ArrowLeft', 'Database'], ['Home', 'Appearance']
        ]) {
            await page.keyboard.press(key);
            await expect(tab(page, name)).toBeFocused();
            await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true');
            await expect(page.getByRole('tabpanel', { name, exact: true })).toBeVisible();
        }
        await page.keyboard.press('Tab');
        await expect(page.getByRole('combobox', { name: 'Theme', exact: true })).toBeFocused();

        await expect(tab(page, 'Extensions')).toHaveCount(0);
    });

    test('Extensions is a peer page with independently focusable settings and a reachable sidebar control', async ({ page }) => {
        await open(page);
        const launcher = page.getByRole('button', { name: 'Extensions', exact: true });
        if (mobile) {
            await expect(launcher).toBeHidden();
            await page.getByRole('button', { name: 'Browse vault', exact: true }).tap();
            const drawer = page.locator('#vault-navigation');
            await expect(drawer.getByRole('button', { name: 'Extensions', exact: true })).toBeInViewport();
            await expect(drawer.locator(':scope > :last-child')).toHaveAttribute('id', 'open-extensions');
        } else {
            await expect(launcher.locator('.nav-row__label')).toBeVisible();
            expect(await launcher.evaluate(button => button.nextElementSibling?.classList.contains('side__foot'))).toBe(true);
            await page.getByRole('button', { name: 'Collapse folders panel', exact: true }).click();
            await expect(launcher.locator('.nav-row__label')).toBeHidden();
            await expect(launcher.locator('svg')).toBeVisible();
        }
        await activate(launcher, mobile);
        const heading = page.getByRole('heading', { name: 'Extensions', exact: true });
        const builtIn = page.getByRole('region', { name: 'Built-in extensions', exact: true });
        await expect(heading).toBeFocused();
        await expect(tab(page, 'Extensions')).toHaveCount(0);
        await expect(builtIn).toContainText('Default · Solarized · Blue · Brown · Terminal · High contrast');
        for (const [name, control] of [
            ['Themes', page.getByRole('list', { name: 'Themes', exact: true })],
            ['WebDAV', page.locator('#provider-webdav')],
            ['Linked local file', page.getByRole('region', { name: 'Linked local file', exact: true }).locator('p').first()],
            ['KeeWebX Connect', page.getByRole('checkbox', { name: 'Allow browser extension connections', exact: true })]
        ] as const) {
            const item = builtIn.getByRole('button', { name, exact: true });
            await activate(item, mobile);
            const settings = page.getByRole('region', { name, exact: true });
            await expect(settings).toBeFocused();
            await expect(control).toBeVisible();
            if (name === 'Themes') {
                await expect(control.getByRole('listitem')).toHaveCount(6);
                await expect(settings.getByRole('combobox')).toHaveCount(0);
            }
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
            await activate(page.getByRole('button', { name: 'Back to extensions', exact: true }), mobile);
            await expect(item).toBeFocused();
        }
        await page.screenshot({ path: test.info().outputPath('installed-extensions.png') });
        await activate(page.getByRole('button', { name: 'Back to vault', exact: true }), mobile);
        await expect(mobile ? page.getByRole('button', { name: 'Browse vault', exact: true }) : launcher).toBeFocused();
    });

    test('returning from Extensions on the unlock screen keeps the chosen vault and clears the credentials', async ({ page }) => {
        await chooseVault(page);
        const launcher = page.getByRole('button', { name: 'Extensions', exact: true });
        const passwordInput = page.locator('#password');
        await expect(page.getByRole('heading', { name: 'tabs.kdbx', exact: true })).toBeVisible();
        await passwordInput.fill(password);
        await page.locator('#unlock-key-file').setInputFiles({
            name: 'disposable.keyx', mimeType: 'application/octet-stream',
            buffer: Buffer.from(await kdbx.Credentials.createRandomKeyFile(2))
        });
        await expect(page.getByRole('button', { name: 'Key file: disposable.keyx', exact: true })).toBeVisible();
        if (mobile) await launcher.tap();
        else await launcher.press('Enter');
        await expect(page.getByRole('heading', { name: 'Extensions', exact: true })).toBeFocused();
        await expect(passwordInput).toHaveCount(0);

        await activate(page.getByRole('button', { name: 'Linked local file', exact: true }), mobile);
        const localFile = page.getByRole('region', { name: 'Linked local file', exact: true });
        await expect(localFile).toBeFocused();
        await expect(localFile.getByRole('checkbox', { name: 'Link to local file' })).toHaveCount(0);
        await activate(page.getByRole('button', { name: 'Back to vault', exact: true }), mobile);

        await expect(launcher).toBeFocused();
        await expect(page.getByRole('heading', { name: 'tabs.kdbx', exact: true })).toBeVisible();
        await expect(passwordInput).toHaveValue('');
        await activate(page.getByText('Unlock options', { exact: true }), mobile);
        await expect(page.getByRole('button', { name: 'Use a key file', exact: true })).toBeVisible();
        await passwordInput.fill(password);
        await page.locator('#unlock').click();
        await expect(page.locator('.entry-row').filter({ hasText: title })).toBeVisible({ timeout: 30_000 });
    });

    test('database drafts survive all category switches and save/export retains encrypted content', async ({ page }) => {
        const entryId = await open(page);
        await activateVaultUtility(page, 'Settings', { touch: mobile });
        await activate(tab(page, 'Saving and content'), mobile);
        await page.locator('#setting-auto-save').selectOption('0');
        await activate(tab(page, 'Database'), mobile);
        const form = page.getByRole('form', { name: /^Database settings: / });
        await form.getByLabel('Vault name', { exact: true }).fill('Retained tabs draft');
        await form.getByText('Advanced', { exact: true }).click();
        await form.getByLabel('Default user', { exact: true }).fill('draft-user');
        for (const name of ['Appearance', 'Security', 'Saving and content']) {
            await activate(tab(page, name), mobile);
            const retained = page.getByRole('form', { name: /^Database settings: /, includeHidden: true });
            await expect(retained).toHaveCount(1);
            await expect(retained).toBeHidden();
            await expect(retained.getByLabel('Vault name', { exact: true })).toHaveValue('Retained tabs draft');
        }
        const webdav = page.getByRole('button', { name: 'WebDAV settings', exact: true });
        await activate(webdav, mobile);
        await expect(page.getByRole('region', { name: 'WebDAV', exact: true })).toBeFocused();
        await activate(page.getByRole('button', { name: 'Back to Settings', exact: true }), mobile);
        await expect(webdav).toBeFocused();
        await expect(tab(page, 'Saving and content')).toHaveAttribute('aria-selected', 'true');
        await activate(tab(page, 'Database'), mobile);
        await expect(form.getByLabel('Vault name', { exact: true })).toHaveValue('Retained tabs draft');
        await expect(form.getByLabel('Default user', { exact: true })).toHaveValue('draft-user');
        await form.getByRole('button', { name: 'Save database settings', exact: true }).click();
        await expect(form.getByRole('status')).toContainText('Saved in browser storage', { timeout: 30_000 });
        const pending = page.waitForEvent('download');
        await form.getByRole('button', { name: 'Download KDBX', exact: true }).click();
        const download = await pending;
        expect(await download.failure()).toBeNull();
        const stream = await download.createReadStream();
        if (!stream) throw new Error('Missing encrypted settings export');
        const chunks: Buffer[] = []; for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        const bytes = Buffer.concat(chunks);
        expect(bytes.includes(Buffer.from(secret))).toBe(false);
        const reopened = await kdbx.Kdbx.load(new Uint8Array(bytes).buffer, new kdbx.Credentials(kdbx.ProtectedValue.fromString(password)));
        expect(reopened.meta.name).toBe('Retained tabs draft');
        expect(reopened.meta.defaultUser).toBe('draft-user');
        const entry = [...reopened.getDefaultGroup().allEntries()].find(value => value.uuid.id === entryId)!;
        expect(entry.fields.get('Title')).toBe(title);
        expect((entry.fields.get('Password') as kdbx.ProtectedValue).getText()).toBe(secret);
        await activate(page.getByRole('button', { name: 'Back to vault', exact: true }), mobile);
        await activateVaultUtility(page, 'Lock');
        await expect(page.locator('#password')).toBeVisible({ timeout: 30_000 });
        await page.reload();
        await page.locator('#password').fill(password); await page.locator('#unlock').click();
        await activateVaultUtility(page, 'Settings', { touch: mobile });
        await activate(tab(page, 'Database'), mobile);
        await expect(form.getByLabel('Vault name', { exact: true })).toHaveValue('Retained tabs draft');
        await form.getByText('Advanced', { exact: true }).click();
        await expect(form.getByLabel('Default user', { exact: true })).toHaveValue('draft-user');
    });
});
