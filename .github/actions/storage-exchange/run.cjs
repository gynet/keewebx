// The Actions artifact client needs the JavaScript action runtime.
const { execFileSync } = require('node:child_process');

execFileSync('node', [
    'node_modules/@playwright/test/cli.js', 'test', '-c', 'e2e/exchange/playwright.config.ts'
], { stdio: 'inherit' });
