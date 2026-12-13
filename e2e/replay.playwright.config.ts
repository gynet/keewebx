import { defineConfig, devices } from '@playwright/test';
import { resolve } from 'node:path';

const port = Number(process.env.KEEWEBX_E2E_PORT || 8142);
const origin = `http://localhost:${port}`;
process.env.KW_E2E_APP_ORIGIN = origin;

export default defineConfig({
    testDir: '.',
    grep: /@release-replay/,
    workers: 1,
    retries: 0,
    timeout: 60_000,
    outputDir: '../.cache/e2e-replay/results',
    reporter: [['line'], ['html', { open: 'never', outputFolder: '../.cache/e2e-replay/report' }]],
    use: {
        baseURL: origin,
        trace: 'on',
        video: { mode: 'on', size: { width: 1280, height: 1000 } },
        launchOptions: { slowMo: 200 }
    },
    projects: [
        { name: 'replay-webdav-chromium', testMatch: '**/next-webdav.spec.ts',
            use: { ...devices['Desktop Chrome'], channel: 'chromium', permissions: ['clipboard-read', 'clipboard-write'] } },
        { name: 'replay-webdav-firefox', testMatch: '**/next-webdav.spec.ts', use: { ...devices['Desktop Firefox'] } },
        { name: 'replay-connect', testMatch: '**/new-interface-connection.spec.ts', use: { trace: 'off', video: 'off' } }
    ],
    webServer: {
        command: 'bun e2e/serve-app.ts',
        cwd: resolve(__dirname, '..'),
        env: { KEEWEBX_E2E_PORT: String(port) },
        url: origin + '/next.html',
        reuseExistingServer: false
    }
});
