import { defineConfig } from '@playwright/test';
import pair from '../offline/pair.config';

const role = process.env.EXCHANGE_SIDE;
if (role !== 'host' && role !== 'runner') throw Error('Select host or runner');
const chromiumRole = process.env.EXCHANGE_PAIR === 'reverse' ? 'runner' : 'host';
const engine = role === chromiumRole ? 'chromium' : 'firefox';

export default defineConfig({
    ...pair,
    // The opposite editor runs on the other machine. This machine's inbox
    // uses a second profile of the one browser available on this runner.
    metadata: { mixedBrowsers: false },
    testDir: '.',
    testMatch: 'exchange.spec.ts',
    projects: pair.projects?.filter(project => project.name === engine),
    outputDir: '../../test-results/exchange-' + role + '-' + (process.env.EXCHANGE_PAIR ?? 'local'),
    retries: 0,
    forbidOnly: true,
    workers: 1,
    timeout: 900_000
});
