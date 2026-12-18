import { defineConfig } from '@playwright/test';
import { resolve } from 'node:path';
import offline from './playwright.config';

const port = process.env.KEEWEBX_E2E_PORT || '8085';
const baseURL = `http://127.0.0.1:${port}`;

// Both engines read the same completed build. Each gets one worker so two
// persistent-profile restart cases never compete within the same project.
export default defineConfig({
    ...offline,
    testMatch: ['next-queue-*.spec.ts', 'next-state-commit.spec.ts', 'next-offline-copies.spec.ts'],
    outputDir: '../../test-results/queue',
    workers: 2,
    projects: offline.projects?.map(project => ({ ...project, workers: 1 })),
    use: { ...offline.use, baseURL },
    webServer: {
        command: 'bun e2e/serve-app.ts',
        cwd: resolve(__dirname, '../..'),
        url: baseURL + '/next.html',
        reuseExistingServer: false
    }
});
