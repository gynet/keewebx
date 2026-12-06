import { test, expect } from '@playwright/test';

for (const entry of ['/app?demo=1', '/classic?demo=1', '/classic/index.html?demo=1']) {
    test(`the current app opens the demo at ${entry}`, async ({ page }) => {
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.goto(entry);
        await page.locator('.entry-row[data-entry="GitHub"]').click();
        await expect(page.locator('#entry-title')).toHaveText('GitHub');
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        await page.getByRole('tab', { name: 'Appearance', exact: true }).click();
        await expect(page.getByRole('combobox', { name: 'Theme', exact: true })).toBeVisible();
        await expect(page.getByRole('radiogroup', { name: 'Interface', exact: true })).toHaveCount(0);
        expect(errors).toEqual([]);
    });
}
