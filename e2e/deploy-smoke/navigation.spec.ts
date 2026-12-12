import { activateDatabaseAction } from '../database-actions';
import { activateEntryAction } from '../entry-actions';
import { expect, test } from '@playwright/test';

for (const width of [1280, 390, 320]) test(`New default and essential actions at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 740 });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('/index.html');
    await page.locator('#open-demo').click();
    await page.locator('.entry-row[data-entry="GitHub"]').click();
    await expect(page.locator('#entry-title')).toHaveText('GitHub');
    await expect(page.getByRole('button', { name: 'Appearance…', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Change icon and color', exact: true }).click();
    const appearance = page.getByRole('dialog', { name: 'Entry appearance', exact: true });
    await expect(appearance).toBeVisible();
    await appearance.getByRole('button', { name: 'Cancel', exact: true }).click();
    await activateEntryAction(page, 'History');
    await page.getByRole('dialog', { name: 'Entry history', exact: true }).getByRole('button', { name: 'Close History', exact: true }).click();
    await expect(page.getByRole('button', { name: 'History', exact: true })).toBeFocused();
    const nav = page.getByRole('navigation', { name: 'Vault', exact: true });
    if (width < 761) {
        await expect(nav).toBeHidden();
        await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeVisible();
        await page.getByRole('button', { name: 'Browse vault', exact: true }).click();
    }
    await expect(nav.locator('.open-vaults__select')).toHaveCount(0);
    await expect(nav.locator('.side__content').getByRole('button', { name: /^Save / })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Lock', exact: true })).toHaveCount(1);
    await activateDatabaseAction(page, /^Save /);
    await page.keyboard.press('Escape');
    await expect(page.locator('#sync-state')).toHaveText('Up to date');
    await nav.getByRole('button', { name: 'Manage Work', exact: true }).click();
    const groups = page.getByRole('dialog', { name: 'Groups', exact: true });
    await groups.getByRole('button', { name: 'Rename group', exact: true }).click();
    await page.getByRole('dialog', { name: 'Rename group', exact: true }).getByRole('button', { name: 'Cancel', exact: true }).click();
    await groups.getByRole('button', { name: 'Close groups', exact: true }).click();
    if (width < 761) {
        await page.getByRole('button', { name: 'Browse vault', exact: true }).click();
        await expect(nav).toBeHidden();
        await expect(page.locator('.phone-bar, .mobile-menu')).toHaveCount(0);
        await expect(page.locator('.mobile-toolbar')).toBeVisible();
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
});

test('an old Classic bookmark opens the current demo', async ({ page }) => {
    await page.goto('/classic.html');
    await page.locator('#open-demo').click();
    await expect(page.locator('.entry-row').first()).toBeVisible();
});

test('default Extensions keeps preview installs and backup creation out of view', async ({ page }) => {
    const catalogRequests: string[] = [];
    page.on('request', request => {
        if (new URL(request.url()).pathname.startsWith('/extensions/')) catalogRequests.push(request.url());
    });
    await page.setViewportSize({ width: 390, height: 740 });
    await page.goto('/index.html');
    await page.getByRole('button', { name: 'Extensions', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Built-in extensions' })).toBeVisible();
    await page.getByRole('button', { name: 'Themes', exact: true }).click();
    await expect(page.getByText(/^Bundled with KeeWebX /)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Browse themes', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Back to extensions', exact: true }).click();
    await page.getByRole('button', { name: 'Browse', exact: true }).click();
    await expect(page.getByText('No additional extensions available.', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Theme pack file', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Browse community themes', exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Pro preview', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Backup history', exact: true })).toHaveCount(0);
    expect(catalogRequests).toEqual([]);
});
