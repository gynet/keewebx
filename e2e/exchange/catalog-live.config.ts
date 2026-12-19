import { defineConfig } from '@playwright/test';

// Explicit opt-in to the same discovery services as the application.
export default defineConfig({
    testDir: '.',
    testMatch: 'catalog-live.spec.ts',
    outputDir: '../../test-results/catalog-live',
    workers: 1,
    retries: 0,
    forbidOnly: true,
    timeout: 210_000,
    use: { trace: 'off', screenshot: 'off', video: 'off' }
});
