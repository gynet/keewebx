import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { pair } from '../core/catalog-round';
import { openSettings, openSyncPanel, reopen } from '../core/queue-editor';
import { revisionFixture } from '../core/revision-fixture';

async function pairEditors(owner: Page, guest: Page) {
    await owner.getByRole('button', { name: 'Invite device Show QR code' }).click();
    const download = owner.waitForEvent('download');
    await owner.getByRole('button', { name: 'Download invitation' }).click();
    const invitation = await download;
    try {
        await guest.locator('.device-sync input[type=file]').last().setInputFiles(await invitation.path());
    } finally { await invitation.delete(); }
    const codes = await Promise.all([owner, guest].map(async page => {
        const local = page.locator('.device-sync__code');
        await expect(local).toBeVisible({ timeout: 30_000 });
        return local.textContent();
    }));
    expect(!!codes[0] && codes[0] === codes[1]).toBe(true);
    await owner.getByRole('button', { name: 'Codes match. Pair devices' }).click();
    for (const page of [owner, guest]) {
        await expect(page.getByRole('button', { name: 'Remove device' })).toBeVisible({ timeout: 30_000 });
    }
}

test('two editors repair missing KDBX history from settings without changing the active file', async ({ baseURL }) => {
    const browsers: Browser[] = [];
    const live = { live: true } as const;
    const load = revisionFixture('admission', baseURL);
    try {
        for (let i = 0; i < 2; i++) {
            browsers.push(await chromium.launch({ executablePath: process.env.KEEWEBX_CHROMIUM_EXECUTABLE }));
        }
        const pages = await Promise.all(browsers.map(async browser => {
            const context = await browser.newContext({ baseURL, serviceWorkers: 'block' });
            return context.newPage();
        }));
        const [owner, guest] = pages;
        const { db, password, enabled } = await openSettings(owner);
        const bytes = async () => Array.from(new Uint8Array(await db.save()));
        const other = await openSettings(guest, { title: 'Travel', bytes: await bytes() });
        await Promise.all([enabled.check(), other.enabled.check()]);
        await pairEditors(owner, guest);
        console.log('PASS two production editors paired by invitation using live discovery');

        // Pairing alone never authorizes history. Enroll both test editors
        // through a separate, real catalog admission on the same origins.
        const fixtures = await Promise.all(pages.map(async page => {
            const fixture = await page.context().newPage();
            await load(fixture);
            await fixture.evaluate(() => window.networkAdmission.useEditorFiles());
            return fixture;
        }));
        await pair(fixtures[0], fixtures[1], live);
        await Promise.all(fixtures.map(fixture => fixture.evaluate(async live => {
            await window.networkAdmission.finish(live, false);
            await window.networkAdmission.retire();
        }, live)));
        console.log('PASS both editors enrolled in a shared catalog');
        const versions: number[][] = [];
        for (const title of ['First', 'Second']) {
            db.getDefaultGroup().entries[0].fields.set('Title', title);
            versions.push(await bytes());
        }
        const root = db.getDefaultGroup().uuid.id;
        const parent = await fixtures[0].evaluate(({ root, versions }) =>
            window.networkAdmission.seedOwnerHistory(root, versions), { root, versions });
        await fixtures[1].evaluate(({ root, parent }) =>
            window.networkAdmission.seedEditor(root, parent), { root, parent });
        await Promise.all(fixtures.map(fixture => fixture.close()));
        await Promise.all(pages.map(async page => {
            await page.bringToFront();
            await reopen(page, password, 'Travel');
            await openSyncPanel(page);
            const section = page.locator('.shared-vaults details');
            if (!await section.evaluate(node => (node as HTMLDetailsElement).open)) {
                await section.locator('summary').click();
            }
            await expect(page.getByRole('button', { name: 'Repair version history' })).toBeEnabled();
        }));
        console.log('PASS repair action available on both editors after restart');
        await owner.getByText('Local version history', { exact: true }).click();
        await owner.getByRole('button', { name: 'Share branch history', exact: true }).click();
        await expect(owner.getByText('Versions available for repair · 3', { exact: true })).toBeVisible();
        console.log('PASS owner prepared three versions from local history in settings');
        const repair = async (expected: number) => {
            await Promise.all(pages.map(page => page.getByRole('button', { name: 'Repair version history' }).click()));
            await Promise.all(pages.map(page => expect(page.getByText(
                'Versions restored · ' + (page === guest ? expected : 0), { exact: true }
            )).toBeVisible({ timeout: 65_000 })));
        };
        await repair(3);
        await repair(0);
        console.log('PASS repeated repair from both settings panels added no versions');
        await reopen(guest, password, 'Travel');
        await openSyncPanel(guest);
        await guest.locator('summary').filter({ hasText: 'Local version history' }).click();
        await expect(guest.getByText('Saved versions · 4', { exact: true })).toBeVisible();
        await expect(guest.getByText('Versions waiting for ancestors · 0', { exact: true })).toBeVisible();
        await expect(guest.getByText('Complete branches · 1', { exact: true })).toBeVisible();
        console.log('PASS three missing KDBX versions restored from settings, current edit retained after unlock');
    } finally {
        await Promise.all(browsers.map(browser => browser.close()));
    }
});
