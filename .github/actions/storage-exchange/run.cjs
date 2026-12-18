// The Actions artifact client needs the JavaScript action runtime.
const { execFileSync } = require('node:child_process');

const { EXCHANGE_PAIR, EXCHANGE_SIDE } = process.env;
if (EXCHANGE_SIDE === 'runner' && ['headless-chromium', 'headless-firefox'].includes(EXCHANGE_PAIR)) {
    execFileSync('bun', ['--no-install', 'companions/headless/tests/receive-browser.ts'], { stdio: 'inherit' });
} else {
    execFileSync('node', [
        'node_modules/@playwright/test/cli.js', 'test', '-c', 'e2e/exchange/playwright.config.ts'
    ], { stdio: 'inherit' });
}
