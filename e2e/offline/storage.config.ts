import { defineConfig } from '@playwright/test';
import queue from './queue.config';

// Exercise the normal build, including the local removal and conflict review UI.
export default defineConfig({
    ...queue,
    testMatch: [queue.testMatch ?? [], 'next-local-removal.spec.ts', 'next-conflict-review.spec.ts'].flat(),
    outputDir: '../../test-results/storage'
});
