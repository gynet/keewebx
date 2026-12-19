import { test, expect } from '@playwright/test';

for (const width of [320, 390, 1280]) test(`vault actions and direct utilities at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/next.html');
    const side = page.locator('.start__side');
    const actions = side.locator('button.add-row');
    await expect(actions).toHaveText([
        'Open a file', 'Create a vault', 'Connect to WebDAV', 'Pair a device', 'Import XML or CSV', 'Try the demo'
    ]);
    await expect(actions.locator('.add-row__icon svg')).toHaveCount(6);
    await expect(side.locator('summary')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Theme', exact: true })).toHaveCount(0);
    for (const name of ['Password generator', 'Extensions', 'Settings']) {
        const action = page.getByRole('button', { name, exact: true });
        await expect(action).toHaveCount(1);
        await expect(action).toBeInViewport();
        expect((await action.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`start-actions-${width}.png`), fullPage: true });
    const generator = page.getByRole('button', { name: 'Password generator', exact: true });
    await generator.focus();
    await generator.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Generate password', exact: true });
    await expect(dialog.getByLabel('Generated password', { exact: true })).not.toHaveValue('');
    await expect(page.locator('.entry-row')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close generator', exact: true }).click();
    await expect(generator).toBeFocused();
    await page.keyboard.press('Control+g');
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await side.getByRole('button', { name: 'Pair a device' }).click();
    await expect(page.getByText(/Devices connect directly by default/)).toBeVisible();
    const toggle = page.getByRole('checkbox', { name: 'Enable device sync', exact: true });
    await expect(toggle).toBeVisible();
    await expect(toggle).not.toBeChecked();
    const state = page.locator('.device-sync__toggle > .muted');
    if (width === 320) await expect(state).toBeHidden();
    else await expect(state).toBeVisible();
    await expect(page.locator('.device-sync')).not.toContainText('P2P');
    const network = page.locator('details.device-sync__network');
    const diagnostics = page.locator('details.device-sync__network-report summary');
    await expect(diagnostics).toBeVisible();
    await expect(diagnostics).toHaveText('Network diagnostics');
    await expect(network).toBeVisible();
    await expect(network.locator('summary')).toHaveText('Advanced settings');
    await expect(network.getByText(/Nostr relays exchange/)).toBeHidden();
    await network.locator('summary').click();
    await expect(network.locator('summary + p strong')).toHaveText('Discovery relays and STUN servers never receive your vault or master password.');
    await expect(network.getByText(/Nostr relays exchange/)).toBeVisible();
    await expect(network.getByLabel('Device discovery relays (wss://)')).toBeVisible();
    await expect(network.getByText(/Both can see your IP address and connection times/)).toBeVisible();
    await expect(network.locator('textarea')).toHaveCount(2);
});

test('a previous generator close cannot cancel the next dialog', async ({ page }) => {
    await page.goto('/next.html');
    const generator = page.getByRole('button', { name: 'Password generator', exact: true });
    const dialog = page.getByRole('dialog', { name: 'Generate password', exact: true });
    await generator.focus();
    await generator.press('Enter');
    await dialog.evaluate(async previous => {
        const closed = new Promise<void>(resolve => previous.addEventListener('close', () => resolve(), { once: true }));
        previous.querySelector<HTMLButtonElement>('.prompt-dialog__close')!.click();
        // Let Preact unmount before the browser delivers the queued close event.
        await Promise.resolve();
        document.querySelector<HTMLButtonElement>('.start__utilities button[aria-label="Password generator"]')!.click();
        await closed;
    });
    await expect(dialog).toBeVisible();
    await dialog.evaluate(element => (element as HTMLDialogElement).close());
    await expect(page.locator('dialog.prompt-dialog--closable')).toHaveCount(0);
    await expect(generator).toBeFocused();
});
