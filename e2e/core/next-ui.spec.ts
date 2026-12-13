import { activateVaultUtility } from './vault-utilities';
import { test, expect, Page } from '@playwright/test';
import path from 'path';

const KDBX4_FILE = path.resolve(__dirname, '../../modules/db/resources/KDBX4.1.kdbx');
const KDBX4_PASSWORD = 'test';

async function openDemo(page: Page): Promise<void> {
    await page.goto('/next.html');
    await page.click('#open-demo');
    await expect(page.locator('.entry-row').first()).toBeVisible({ timeout: 15000 });
}

test.describe('New interface', () => {
    test('the demo opens with a distinct high-resolution vault icon for every entry without network access', async ({ page }) => {
        const requests: string[] = [];
        await page.goto('/next.html');
        await expect(page.locator('#open-demo')).toBeVisible();
        // Block HTTP(S) only. WebKit's offline emulation also blocks the local Argon2 blob worker.
        await page.route(/^https?:/, route => {
            requests.push(route.request().url());
            return route.abort();
        });
        await page.locator('#open-demo').click();
        const icons = page.locator('.entry-row .tile img[src^="data:image/png;base64,"]');
        await expect(icons).toHaveCount(21, { timeout: 15000 });
        await expect(icons.first()).toHaveCSS('width', '36px');
        await expect.poll(() => icons.evaluateAll(images => new Set((images as HTMLImageElement[])
            .filter(img => img.naturalWidth >= 128 && img.naturalHeight >= 128).map(img => img.src)).size)).toBe(21);
        expect(requests).toEqual([]);
    });

    test('opens the demo, shows an entry, copies a field, searches and filters', async ({ page, context, browserName }) => {
        if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write']);
        await openDemo(page);
        await expect(page.locator('#sync-state')).toHaveText('Up to date');
        await expect(page.locator('.list__meta')).toHaveText('21 items');

        await page.click('.entry-row[data-entry="GitHub"]');
        await expect(page.locator('#entry-title')).toHaveText('GitHub');
        await expect(page.locator('[data-field="user"] .field__value')).toHaveText('demouser');
        await expect(page.locator('[data-field="otp"] .field__value')).toHaveText(/^\d{3} \d{3}$/);

        await page.locator('[data-field="user"] .field__action').click();
        await expect(page.locator('[data-field="user"] .field__action')).toHaveText('Copied');
        if (browserName === 'chromium') expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('demouser');

        await page.locator('[data-field="password"] .icon-btn').click();
        await expect(page.locator('[data-field="password"] .field__value')).not.toHaveText(/•/);

        await page.fill('#search', 'mail');
        await expect(page.locator('.entry-row').first()).toContainText(/mail/i);
        await page.fill('#search', '');

        await page.getByRole('button', { name: '2fa', exact: true }).click();
        const count = await page.locator('.entry-row').count();
        expect(count).toBeGreaterThan(0);
        expect(count).toBeLessThan(21);
    });

    test('locks back to the start screen', async ({ page }) => {
        await openDemo(page);
        await activateVaultUtility(page, 'Lock');
        await expect(page.locator('#open-demo')).toBeVisible({ timeout: 15000 });
        await expect(page.locator('.entry-row')).toHaveCount(0);
    });

    test('unlocks a file from this device and remembers it', async ({ page }) => {
        await page.goto('/next.html');
        await page.setInputFiles('#open-file-input', KDBX4_FILE);
        await expect(page.locator('.card__title')).toHaveText('KDBX4.1.kdbx');

        await page.fill('#password', 'wrong');
        await page.click('#unlock');
        await expect(page.locator('#unlock-error')).toHaveText('Wrong password', { timeout: 30000 });

        await page.fill('#password', KDBX4_PASSWORD);
        await page.click('#unlock');
        await expect(page.locator('.entry-row').first()).toBeVisible({ timeout: 30000 });

        // Entry rendering precedes completion of the imported file's cache write.
        await expect(page.locator('#sync-state')).toHaveText('Up to date', { timeout: 30000 });

        // After a reload the vault is in the list and only needs the password.
        await page.reload();
        await expect(page.locator('.vault-row[data-vault="KDBX4.1"]')).toHaveClass(/vault-row--on/, { timeout: 15000 });
        await page.fill('#password', KDBX4_PASSWORD);
        await page.click('#unlock');
        await expect(page.locator('.entry-row').first()).toBeVisible({ timeout: 30000 });
    });

    test('phone layout shows one pane at a time', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await openDemo(page);
        await expect(page.locator('.side')).toBeHidden();
        await page.click('.entry-row[data-entry="GitHub"]');
        await expect(page.locator('#entry-title')).toBeVisible();
        await expect(page.locator('.list')).toBeHidden();
    });
});


for (const entry of ['/?ui=classic', '/classic.html', '/classic/index.html']) {
    test(`an existing bookmark at ${entry} opens the current app`, async ({ page }) => {
        await page.goto(entry);
        await page.locator('#open-demo').click();
        await expect(page.locator('.entry-row').first()).toBeVisible();
        const url = new URL(page.url());
        expect(url.pathname + url.search).toBe(entry);
        await activateVaultUtility(page, 'Settings');
        await page.getByRole('tab', { name: 'Appearance', exact: true }).click();
        await expect(page.getByRole('radiogroup', { name: 'Interface', exact: true })).toHaveCount(0);
    });
}
