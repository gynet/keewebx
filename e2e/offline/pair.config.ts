import { defineConfig } from '@playwright/test';
import { resolve } from 'node:path';
import queue from './queue.config';

// Use both engines even when --project selects just one direction.
export default defineConfig({
    ...queue,
    metadata: { mixedBrowsers: true },
    testDir: '../pair',
    testMatch: '*.spec.ts',
    outputDir: '../../test-results/pair',
    webServer: {
        command: 'bun e2e/serve-app.ts --pair',
        cwd: resolve(__dirname, '../..'),
        url: queue.use!.baseURL + '/next.html',
        timeout: 180_000,
        reuseExistingServer: false
    }
});
