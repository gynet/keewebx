import { defineConfig } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import offline from './playwright.config';

const root = process.env.KEEWEBX_RELEASE_DIR;
if (!root) throw Error('Set KEEWEBX_RELEASE_DIR to the extracted KeeWebX directory.');
if (!process.env.KEEWEBX_KEEPASSXC_CLI) throw Error('Set KEEWEBX_KEEPASSXC_CLI to the KeePassXC CLI executable.');

const metadata = JSON.parse(readFileSync(resolve(root, 'WEB-PACKAGE.json'), 'utf8'));
if (metadata.interface !== 'new' || metadata.entry !== 'index.html') {
    throw Error('Expected a KeeWebX package with the current browser interface.');
}

// Both modes use the extracted files. The existing preview route serves
// the package under its own path without rebuilding the workspace.
const hosted = process.env.KEEWEBX_RELEASE_HTTP === '1';
const port = process.env.KEEWEBX_E2E_PORT || '8085';
const entry = hosted ? `http://127.0.0.1:${port}/preview/index.html` :
    pathToFileURL(resolve(root, metadata.entry)).href;

export default defineConfig({
    ...offline,
    testMatch: 'next-kdbx-roundtrip.spec.ts',
    outputDir: '../../test-results/roundtrip',
    use: { ...offline.use, offline: !hosted, baseURL: entry },
    webServer: hosted ? {
        command: 'bun e2e/serve-app.ts',
        cwd: resolve(__dirname, '../..'),
        env: { KEEWEBX_PREVIEW_DIST: resolve(root), KEEWEBX_E2E_PORT: port },
        url: entry,
        reuseExistingServer: false
    } : undefined
});
