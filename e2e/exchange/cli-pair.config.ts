import { defineConfig } from '@playwright/test';
import inbox from './inbox.config';

// Playwright's failure context can include an accessibility snapshot even with tracing off.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1';

export default defineConfig({
    ...inbox,
    testMatch: 'cli-pair.spec.ts',
    outputDir: '../../test-results/cli-pair',
    use: { ...inbox.use, trace: 'off', screenshot: 'off', video: 'off' }
});
