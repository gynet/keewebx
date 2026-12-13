import { expect, test } from '@playwright/test';
import { fixturePack } from '../../modules/extension-contract/tests/fixture';
import { activateVaultUtility, expectNoThemeShortcut, openThemeSettings } from './vault-utilities';

const importRequirement = 'Local theme pack tests require a build with KEEWEBX_THEME_PACK_IMPORT=1';

for (const width of [320, 1280]) test('offline theme preview, safe apply, pause, reload and removal at ' + width + 'px', async ({ page }) => {
    const remote: string[] = [];
    let offline = false;
    await page.route(/^https?:\/\//, async route => {
        const url = new URL(route.request().url());
        const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
        if (!local) remote.push(url.origin);
        if (offline || !local) await route.abort();
        else await route.continue();
    });
    await page.setViewportSize({ width, height: width === 320 ? 650 : 820 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/next.html');
    await page.locator('#open-demo').click();
    await expect(page.locator('.entry-row').first()).toBeVisible();
    const picker = await openThemeSettings(page);
    await picker.selectOption('sl');
    const pageRoot = page.locator('html');
    const workspace = page.locator('.community-workspace-theme');
    const browse = page.getByRole('button', { name: 'Browse', exact: true });
    const backToVault = page.getByRole('button', { name: 'Back to vault', exact: true });
    const packInput = page.getByLabel('Theme pack file', { exact: true });
    const upload = (value: unknown) => packInput.setInputFiles({
        name: 'harbor.kwx.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value))
    });

    // Block network access while preserving WebKit's local File and blob loading.
    offline = true;
    const browseThemes = page.getByRole('button', { name: 'Browse themes', exact: true });
    await expect(browseThemes, importRequirement).toBeVisible();
    await browseThemes.click();
    await expect(browse).toHaveAttribute('aria-pressed', 'true');
    await expectNoThemeShortcut(page);
    await expect(packInput, importRequirement).toBeAttached();
    const pack = fixturePack();
    await upload({ ...pack, unsupported: true });
    await expect(page.getByRole('alert')).toContainText('unsupported theme data');
    await upload(pack);
    const sample = page.getByRole('region', { name: 'Example vault', exact: true });
    if (width === 320) {
        await expect(page.getByRole('button', { name: 'Back to extensions', exact: true })).toBeInViewport({ ratio: 1 });
    }
    await expect(sample).toHaveCSS('background-color', 'rgb(245, 251, 250)');
    await page.getByRole('button', { name: 'Dark', exact: true }).click();
    await expect(sample).toHaveCSS('background-color', 'rgb(16, 33, 43)');
    await expect(pageRoot).toHaveAttribute('data-kx-palette', 'sl');
    await expect(workspace).toHaveCount(0);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(sample).toHaveCount(0);
    await upload(pack);
    await page.getByRole('button', { name: 'Install and apply', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Use built-in theme', exact: true })).toBeVisible();
    if (width === 320) {
        await expect(page.getByRole('button', { name: 'Back to extensions', exact: true })).toBeInViewport({ ratio: 1 });
    }
    await page.screenshot({ path: test.info().outputPath('installed-theme.png') });
    await page.getByRole('button', { name: 'Back to Settings', exact: true }).click();
    await expect(browseThemes).toBeFocused();
    await backToVault.click();
    await expect(workspace).toHaveCSS('background-color', 'rgb(245, 251, 250)');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(workspace).toHaveCSS('background-color', 'rgb(16, 33, 43)');
    // A dialog inside the themed workspace must still use the trusted Solarized palette.
    await page.getByRole('button', { name: 'Entry templates…', exact: true }).click();
    const dialog = workspace.getByRole('dialog', { name: 'Entry templates', exact: true });
    await expect(dialog).toHaveCSS('background-color', 'rgb(253, 246, 227)');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    await openThemeSettings(page);
    await expect(picker).toHaveValue('sl');
    await expect(picker).toHaveCSS('--kx-bg', '#fdf6e3');
    await expect(picker).toHaveCSS('color', 'rgb(50, 75, 80)');
    const workspacePicker = page.getByRole('combobox', { name: 'Vault workspace theme', exact: true });
    await expect(workspacePicker.locator('option:checked')).toHaveText('Harbor');
    await workspacePicker.selectOption({ label: 'Built-in theme' });
    await backToVault.click();
    await expect(workspace).toHaveCount(0);
    await expect(pageRoot).toHaveAttribute('data-kx-palette', 'sl');

    await openThemeSettings(page);
    await expect(workspacePicker.locator('option:checked')).toHaveText('Built-in theme');
    await workspacePicker.selectOption({ label: 'Harbor' });
    await backToVault.click();
    await expect(workspace).toHaveCSS('background-color', 'rgb(16, 33, 43)');

    await activateVaultUtility(page, 'Extensions');
    await page.getByRole('button', { name: 'Pause community extensions', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Community extensions are paused.' })).toBeVisible();
    await backToVault.click();
    await expect(workspace).toHaveCount(0);
    offline = false;
    await page.reload();
    await expect(pageRoot).toHaveAttribute('data-kx-palette', 'sl');
    await expect(workspace).toHaveCount(0);

    await page.locator('#open-demo').click();
    await expect(page.locator('.entry-row').first()).toBeVisible();
    await activateVaultUtility(page, 'Extensions');
    await page.getByRole('button', { name: 'Resume community extensions', exact: true }).click();
    await backToVault.click();
    await expect(workspace).toHaveCSS('background-color', 'rgb(16, 33, 43)');
    await activateVaultUtility(page, 'Extensions');
    await page.getByRole('region', { name: 'Community themes', exact: true }).getByRole('button', { name: /^Harbor/ }).click();
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByRole('dialog', { name: 'Remove theme pack?', exact: true }).getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Community themes', exact: true })).toHaveCount(0);
    await backToVault.click();
    await expect(workspace).toHaveCount(0);
    expect(remote).toEqual([]);
});

test('small vault actions and Markdown links stay readable with a community theme', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/next.html');
    await page.locator('#open-demo').click();
    await activateVaultUtility(page, 'Extensions');
    await page.getByRole('button', { name: 'Browse', exact: true }).click();
    const pack = fixturePack();
    const [pair] = pack.contributes;
    const accent = { accent: '#438481', accentText: '#000000' };
    const packInput = page.getByLabel('Theme pack file', { exact: true });
    await expect(packInput, importRequirement).toBeAttached();
    await packInput.setInputFiles({
        name: 'harbor.kwx.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify({
            ...pack, contributes: [{ ...pair, light: { ...pair.light, ...accent }, dark: { ...pair.dark, ...accent } }],
        })),
    });
    await page.getByRole('button', { name: 'Install and apply', exact: true }).click();
    await page.getByRole('button', { name: 'Back to vault', exact: true }).click();
    await page.locator('.entry-row[data-entry="GitHub"]').click();

    const notes = page.getByRole('region', { name: 'Notes', exact: true });
    const editNotes = notes.getByRole('button', { name: 'Edit notes', exact: true });
    await editNotes.click();
    await notes.getByRole('textbox', { name: 'Notes', exact: true }).fill('[Example link](https://example.invalid/notes)');
    await notes.getByRole('button', { name: 'Save', exact: true }).click();

    const website = page.locator('.field[data-field="url"]');
    for (const [colorScheme, text] of [['light', 'rgb(18, 47, 51)'], ['dark', 'rgb(241, 248, 250)']] as const) {
        await page.emulateMedia({ colorScheme });
        await expect(website.getByRole('button', { name: 'Copy', exact: true })).toHaveCSS('color', text);
        await expect(website.getByRole('link', { name: 'Open', exact: true })).toHaveCSS('color', text);
        await expect(editNotes).toHaveCSS('color', text);
        await expect(notes.getByRole('link', { name: 'Example link', exact: true })).toHaveCSS('color', text);
        await expect(page.locator('.community-workspace-theme')).toHaveCSS('--kx-acc', accent.accent);
    }

    await page.locator('.entry-icon-trigger').click();
    const dialog = page.locator('.community-workspace-theme').getByRole('dialog', { name: 'Entry appearance', exact: true });
    await expect(dialog).toBeVisible();
    const coreAccent = await page.locator('html').evaluate(el => getComputedStyle(el).getPropertyValue('--kx-core-acc'));
    expect(coreAccent).toBeTruthy();
    expect(coreAccent).not.toBe(accent.accent);
    await expect(dialog).toHaveCSS('--kx-link', coreAccent);
    await expect(dialog).toHaveCSS('--kx-acc', coreAccent);
});
