import { test, expect } from '@playwright/test';

test('shared advanced settings persist on creation and editing, while cancel leaves the database intact', async ({ page }) => {
    await page.goto('/next.html');
    await page.click('#create-vault');
    await expect(page.locator('.database-advanced')).not.toHaveAttribute('open', '');
    await page.getByLabel('Vault name', { exact: true }).fill('Settings test');
    await page.getByText('Advanced', { exact: true }).click();
    await page.getByLabel('Default user', { exact: true }).fill('  initial-user  ');
    await page.getByLabel('Key derivation function', { exact: true }).selectOption('Argon2id');
    await page.getByLabel('Iterations', { exact: true }).fill('3');
    await page.getByLabel('Memory, KiB', { exact: true }).fill('16384');
    await page.getByLabel('Parallelism', { exact: true }).fill('2');
    await page.getByLabel('History length, records per entry', { exact: true }).fill('17');
    await page.getByLabel('Master password', { exact: true }).fill('settings password');
    await page.getByLabel('Confirm password', { exact: true }).fill('settings password');
    await page.getByRole('button', { name: 'Create vault', exact: true }).click();
    await expect(page.locator('#sync-state')).toHaveText('Up to date', { timeout: 30000 });
    await page.click('#open-settings');
    await page.getByRole('tab', { name: 'Database', exact: true }).click();
    await page.getByText('Advanced', { exact: true }).click();
    await expect(page.getByLabel('Default user', { exact: true })).toHaveValue('initial-user');
    await expect(page.getByLabel('Key derivation function', { exact: true })).toHaveValue('Argon2id');
    await expect(page.getByLabel('Iterations', { exact: true })).toHaveValue('3');
    await page.getByLabel('Default user', { exact: true }).fill('canceled-user');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.locator('#settings-back')).toHaveCount(0);
    await expect(page.getByRole('form', { name: /^Database settings: / })).toHaveCount(0);
    await page.click('#open-settings');
    await page.getByRole('tab', { name: 'Database', exact: true }).click();
    await page.getByText('Advanced', { exact: true }).click();
    await expect(page.getByLabel('Default user', { exact: true })).toHaveValue('initial-user');
    await page.getByLabel('Vault name', { exact: true }).fill('Renamed vault');
    await page.getByLabel('Default user', { exact: true }).fill('  saved-user  ');
    await page.getByLabel('Enable trash', { exact: true }).uncheck();
    // A periodic/focus save may run while the settings draft is being edited.
    // This case tests applying an idle draft; concurrent-save denial is covered separately.
    await expect(page.locator('#sync-state')).toHaveText('Unsaved draft', { timeout: 30_000 });
    await page.getByRole('button', { name: 'Save database settings', exact: true }).click();
    const status = page.getByRole('status');
    const saved = 'Saved in browser storage. Download KDBX to update your external copy.';
    const saving = 'A save is in progress. Wait for it to finish, then retry.';
    await expect.poll(async () => [saved, saving].includes(await status.textContent() ?? '')).toBe(true);
    if (await status.textContent() === saving) {
        // Autosave can still be finishing the initial vault. The guard must retain
        // every setting so an ordinary retry can apply the complete draft.
        await expect(page.getByLabel('Vault name', { exact: true })).toHaveValue('Renamed vault');
        await expect(page.getByLabel('Default user', { exact: true })).toHaveValue('  saved-user  ');
        await expect(page.getByLabel('Enable trash', { exact: true })).not.toBeChecked();
        await expect(page.locator('#sync-state')).toHaveText('Unsaved draft', { timeout: 30000 });
        await page.getByRole('button', { name: 'Save database settings', exact: true }).click();
    }
    await expect(status).toHaveText(saved);
    await expect(page.locator('#sync-state')).toHaveText('Up to date', { timeout: 30_000 });
    await page.click('#settings-back');
    await page.click('#lock');
    await expect(page.locator('#password')).toBeVisible();
    await page.reload();
    await page.fill('#password', 'settings password');
    await page.click('#unlock');
    await page.click('#open-settings');
    await page.getByRole('tab', { name: 'Database', exact: true }).click();
    await page.getByText('Advanced', { exact: true }).click();
    await expect(page.getByLabel('Vault name', { exact: true })).toHaveValue('Renamed vault');
    await expect(page.getByLabel('Default user', { exact: true })).toHaveValue('saved-user');
    await expect(page.getByLabel('Enable trash', { exact: true })).not.toBeChecked();
    await expect(page.getByLabel('History length, records per entry', { exact: true })).toHaveValue('17');
    await expect(page.getByLabel('Key derivation function', { exact: true })).toHaveValue('Argon2id');
    await expect(page.getByLabel('Memory, KiB', { exact: true })).toHaveValue('16384');
    await expect(page.getByLabel('Parallelism', { exact: true })).toHaveValue('2');
    await page.click('#settings-back');
    await page.getByRole('button', { name: 'New entry', exact: true }).click();
    await expect(page.locator('.entry-editor').getByLabel('Username', { exact: true })).toHaveValue('saved-user');
});
