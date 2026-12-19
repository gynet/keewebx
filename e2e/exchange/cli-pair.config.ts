import { defineConfig } from '@playwright/test';
import inbox from './inbox.config';

// Playwright's failure context can include an accessibility snapshot even with tracing off.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1';

export default defineConfig({
    ...inbox,
    testMatch: 'cli-pair.spec.ts',
    // Discovery runs on pairing, catalog open, first share and a full CLI restart.
    timeout: 480_000,
    outputDir: '../../test-results/cli-pair',
    use: { ...inbox.use, trace: 'off', screenshot: 'off', video: 'off' }
});
