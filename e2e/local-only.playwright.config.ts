import { defineConfig } from '@playwright/test';
import core from './core-ci.playwright.config';

export default defineConfig({
    ...core,
    testDir: './local-only',
    outputDir: './test-results-local-only',
    globalSetup: undefined,
    webServer: undefined,
    reporter: 'line'
});
