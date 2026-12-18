import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import type { review } from '../../core/ui/tests/vault-conflicts';

declare global {
    interface Window { review: typeof review }
}

async function loadFixture(page: Page, info: TestInfo, fixture: 'conflict-choices' | 'vault-conflicts') {
    const dir = info.outputPath('fixture');
    const project = fixture === 'conflict-choices' ? 'ui-kit' : 'ui';
    execFileSync('bun', ['build', fixture + '.tsx', '--outdir', dir, '--format=iife', '--loader', '.svg:text',
        '--jsx-import-source', 'preact'], { cwd: resolve(__dirname, '../../core', project, 'tests') });
    page.on('pageerror', error => { throw error; });
    await page.addStyleTag({ path: join(dir, fixture + '.css') });
    await page.addScriptTag({ path: join(dir, fixture + '.js') });
}

for (const width of [320, 1024]) {
    test(`same-title entries retain field indices and support keyboard selection at ${width}px`, async ({ page }, info) => {
        await page.setViewportSize({ width, height: 720 });
        await loadFixture(page, info, 'conflict-choices');
        const entries = page.locator('.conflict-choices__entry');
        await expect(entries).toHaveCount(2);
        await expect(entries.first().locator('fieldset')).toHaveCount(2);
        await expect(entries.last().locator('fieldset')).toHaveCount(1);
        await expect(page.locator('input:checked')).toHaveCount(0);
        const field = page.getByRole('group', { name: 'Same title · Field 2' });
        await expect(field).toContainText('Empty');
        await expect(field).toContainText('Removed');
        await field.getByRole('radio').first().press('Space');
        await expect(page.locator('output')).toHaveText('-,-,local');
        await field.getByRole('radio').first().press('ArrowRight');
        await expect(page.locator('output')).toHaveText('-,-,remote');
        await entries.last().getByText('Local', { exact: true }).click();
        await expect(page.locator('output')).toHaveText('-,local,remote');
        const [left, right] = await field.locator('label').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
        expect(left === right).toBe(width > 380);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    });

    test(`editing invalidates old decisions and delayed saves leave other branches open at ${width}px`, async ({ page }, info) => {
        await page.setViewportSize({ width, height: 720 });
        await loadFixture(page, info, 'vault-conflicts');
        const dialog = page.getByRole('dialog');
        const open = async (name: string) => {
            await page.locator('.vault-conflicts__row').filter({ hasText: name }).getByRole('button').click();
            await expect(dialog.getByRole('radio')).toHaveCount(2);
            await expect(dialog.getByRole('radio', { checked: true })).toHaveCount(0);
            await expect(save).toBeDisabled();
        };
        const save = dialog.getByRole('button', { name: 'Save and sync' });
        await open('First');
        await dialog.getByRole('radio').last().check();
        await page.evaluate(() => { window.review.edit(); window.review.show(['First', 'Second']); });
        await expect(dialog).toHaveCount(0);
        await open('First');
        await dialog.getByRole('radio').first().check();
        await page.evaluate(() => window.review.replace());
        await save.click();
        await expect(dialog).toHaveCount(0);
        expect(await page.evaluate(() => window.review.resolved)).toEqual([]);
        await open('First');
        await page.evaluate(() => { window.review.setReady(false); window.review.show(['First', 'Second']); });
        await expect(dialog).toHaveCount(0);
        await page.evaluate(() => { window.review.setReady(true); window.review.show(['First', 'Second']); });
        await expect(dialog).toHaveCount(0);
        await open('First');
        await dialog.getByRole('radio').last().check();
        await save.click();
        await expect(save).toBeDisabled();
        await page.evaluate(() => window.review.show(['Second']));
        await open('Second');
        await dialog.getByRole('radio').first().check();
        await page.evaluate(async () => {
            window.review.finish();
            await new Promise(resolve => requestAnimationFrame(resolve));
        });
        await expect(save).toBeEnabled();
        await expect(dialog.getByRole('radio').first()).toBeChecked();
        expect(await page.evaluate(() => window.review.resolved)).toEqual(['First/local-2/remote']);
    });
}
