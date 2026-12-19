import { defineConfig } from '@playwright/test';
import queue from '../offline/queue.config';

// Explicit opt-in. The stock build uses live discovery, unlike offline queue checks.
export default defineConfig({
    ...queue,
    testDir: '.',
    testMatch: 'inbox.spec.ts',
    projects: queue.projects?.filter(project => project.name === 'chromium'),
    outputDir: '../../test-results/inbox',
    workers: 1,
    retries: 0,
    forbidOnly: true,
    timeout: 210_000,
    use: { ...queue.use, trace: 'off', screenshot: 'off', serviceWorkers: 'block' }
});
