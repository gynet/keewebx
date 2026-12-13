import { expect, type Page } from '@playwright/test';

/** Follow the visible application controls on desktop, phone and the locked start screen. */
export async function activateVaultUtility(page: Page, name: string, options: { touch?: boolean; browseName?: string; start?: boolean } = {}) {
    // Wait for the requested surface: unlock/demo loading may still show Start's Settings.
    if (options.start) await expect(page.locator('.start')).toBeVisible();
    else await expect(page.locator('.vault')).toBeAttached({ timeout: 30_000 });
    const closeEntryActions = page.getByRole('group', { name: 'Entry actions', exact: true })
        .getByRole('button', { name: 'Close actions', exact: true });
    if (await closeEntryActions.isVisible()) {
        if (options.touch) await closeEntryActions.tap(); else await closeEntryActions.click();
    }
    const action = page.getByRole('button', { name, exact: true }).filter({ visible: true });
    const browse = page.getByRole('button', { name: options.browseName ?? 'Browse vault', exact: true });
    const reveal = page.locator('.mobile-toolbar__reveal');
    const menu = page.locator('.mobile-toolbar > .entry-more > button');
    await expect.poll(async () => await action.isVisible() || await browse.isVisible() || await reveal.isVisible()).toBe(true);
    if (!await action.isVisible()) {
        const closeActions = page.getByRole('group', { name: 'Entry actions', exact: true })
            .getByRole('button', { name: 'Close actions', exact: true });
        if (await closeActions.isVisible()) {
            if (options.touch) await closeActions.tap(); else await closeActions.click();
        }
        if (await reveal.isVisible()) {
            if (options.touch) await reveal.tap(); else await reveal.click();
        }
        const menuAction = page.locator('.mobile-toolbar > .entry-more').getByRole('button', { name, exact: true, includeHidden: true });
        const launcher = await menu.isVisible() && await menuAction.count() ? menu : browse;
        if (options.touch) await launcher.tap(); else await launcher.click();
    }
    await expect(action).toHaveCount(1);
    if (options.touch) await action.tap();
    else if (page.context().browser()?.browserType().name() === 'firefox' &&
        await action.evaluate(button => !!button.closest('.side__foot'))) {
        // Firefox can report a bottom-edge click without delivering native pointer
        // events. Use the footer button's real keyboard activation in that driver.
        await action.focus();
        await expect(action).toBeFocused();
        await action.press('Enter');
    } else await action.click();
}

export async function expectNoThemeShortcut(page: Page) {
    const theme = { name: 'Theme', exact: true, includeHidden: true };
    await expect(page.getByRole('button', theme)).toHaveCount(0);
    await expect(page.getByRole('dialog', theme)).toHaveCount(0);
}

export async function openThemeSettings(page: Page, options: { start?: boolean; touch?: boolean } = {}) {
    await activateVaultUtility(page, 'Settings', options);
    const appearance = page.getByRole('tabpanel', { name: 'Appearance', exact: true });
    await expect(appearance).toBeVisible();
    await expectNoThemeShortcut(page);
    return appearance.getByRole('combobox', { name: 'Theme', exact: true });
}

export async function openStartAutoSave(page: Page) {
    await activateVaultUtility(page, 'Settings', { start: true });
    await page.getByRole('tab', { name: 'Saving and content', exact: true }).click();
    return page.getByRole('combobox', { name: 'Auto-save and sync', exact: true });
}
