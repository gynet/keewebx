import type { Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import type { revisionState } from '../../extensions/keewebx-mesh/tests/revision-state-fixture';
import type { revisionTest } from '../../extensions/keewebx-mesh/tests/revision-storage-fixture';

declare global {
    interface Window {
        revisionState: typeof revisionState;
        revisionTest: typeof revisionTest;
    }
}

export const loadStorage = revisionFixture('storage');

// Exercise the adapters without adding a test hook to the app.
// Each context owns its synthetic origin, including IndexedDB.
export function revisionFixture(name: 'storage' | 'transfer' | 'admission' | 'state' | 'inbox', origin = 'http://127.0.0.1') {
    let bundle: string;
    return async (page: Page) => {
        bundle ??= execFileSync('bun', ['build', 'extensions/keewebx-mesh/tests/revision-' + name + '-fixture.ts',
            '--target=browser', '--format=iife'], { cwd: resolve(__dirname, '../..'), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
        await page.route('**/*', route => {
            if (route.request().url() === origin + '/fixture.js') {
                return route.fulfill({ contentType: 'application/javascript', body: bundle });
            }
            if (route.request().url() !== origin + '/') return route.abort();
            return route.fulfill({ contentType: 'text/html', body: '<script src="/fixture.js"></script>' });
        });
        await page.goto(origin);
    };
}
