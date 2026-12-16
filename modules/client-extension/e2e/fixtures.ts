import { test as base, chromium, type BrowserContext } from '@playwright/test';
import path from 'path';

export const test = base.extend<{
    context: BrowserContext;
    extensionId: string;
}>({
    context: async ({}, use) => {
        const pathToExtension = path.join(__dirname, '..', 'dist', 'chrome');
        const context = await chromium.launchPersistentContext('', {
            channel: 'chromium',
            headless: true,
            args: [
                `--disable-extensions-except=${pathToExtension}`,
                `--load-extension=${pathToExtension}`,
            ],
        });
        try {
            // Chromium can reuse a newly opened blank tab for the first-run options page.
            // Let onInstalled finish navigating before a test creates its own tab.
            await base.expect.poll(() => context.pages().some(page =>
                /^chrome-extension:\/\/[^/]+\/pages\/options\.html/.test(page.url())
            )).toBe(true);
            await use(context);
        } finally {
            await context.close();
        }
    },
    extensionId: async ({ context }, use) => {
        let [sw] = context.serviceWorkers();
        if (!sw) sw = await context.waitForEvent('serviceworker');
        const extensionId = sw.url().split('/')[2];
        await use(extensionId);
    },
});

export const expect = test.expect;
