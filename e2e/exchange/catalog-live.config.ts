import { defineConfig } from '@playwright/test';
import queue from '../offline/queue.config';

// Explicit opt-in to the same discovery services as the application.
export default defineConfig({
    testDir: '.',
    testMatch: ['catalog-live.spec.ts', 'history-live.spec.ts'],
    webServer: queue.webServer,
    outputDir: '../../test-results/catalog-live',
    workers: 1,
    retries: 0,
    forbidOnly: true,
    timeout: 210_000,
    use: { baseURL: queue.use?.baseURL, trace: 'off', screenshot: 'off', video: 'off' }
});
