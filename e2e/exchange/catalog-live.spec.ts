import { chromium, test, type Browser } from '@playwright/test';
import { exerciseCatalog } from '../core/catalog-round';
import { revisionFixture } from '../core/revision-fixture';

test('live discovery forwards only current shares after a restart and a withdrawal', async () => {
    const browsers: Browser[] = [];
    const load = revisionFixture('admission');
    try {
        for (let i = 0; i < 3; i++) {
            browsers.push(await chromium.launch({ executablePath: process.env.KEEWEBX_CHROMIUM_EXECUTABLE }));
        }
        const pages = await Promise.all(browsers.map(async browser => {
            const page = await browser.newPage({ serviceWorkers: 'block' });
            await load(page);
            return page;
        }));
        await exerciseCatalog(pages, { live: true }, step => console.log('PASS', step));
    } finally {
        await Promise.all(browsers.map(browser => browser.close()));
    }
});
