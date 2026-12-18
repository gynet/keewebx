import { defineConfig } from '@playwright/test';
import pair from '../offline/pair.config';
import { groupMember } from './channel';

const member = groupMember();
const role = process.env.EXCHANGE_SIDE;
if (!member && role !== 'host' && role !== 'runner') throw Error('Select host or runner');
const chromiumRole = process.env.EXCHANGE_PAIR === 'reverse' ? 'runner' : 'host';
const chromium = member ? member.index % 2 === 0 : role === chromiumRole;
const engine = chromium ? 'chromium' : 'firefox';
const label = member ? 'group' + member.size + '-' + member.index : role + '-' + (process.env.EXCHANGE_PAIR ?? 'local');

export default defineConfig({
    ...pair,
    // The opposite editor runs on the other machine. This machine's inbox
    // uses a second profile of the one browser available on this runner.
    metadata: { mixedBrowsers: false },
    testDir: '.',
    testMatch: member ? 'multi.spec.ts' : 'exchange.spec.ts',
    projects: pair.projects?.filter(project => project.name === engine),
    outputDir: '../../test-results/exchange-' + label,
    retries: 0,
    forbidOnly: true,
    workers: 1,
    timeout: 900_000
});
