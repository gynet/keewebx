import { defineConfig } from '@playwright/test';
import queue from './queue.config';

export default defineConfig({
    ...queue,
    metadata: { mixedBrowsers: true },
    testDir: '.',
    testMatch: 'recovery.spec.ts',
    outputDir: '../../test-results/offline-recovery'
});
