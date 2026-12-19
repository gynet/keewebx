import { expect, type Page } from '@playwright/test';
import type { networkAdmission } from '../../extensions/device-sync/tests/revision-admission-fixture';

declare global {
    interface Window { networkAdmission: typeof networkAdmission }
}

type Discovery = Parameters<typeof networkAdmission.start>[0];

export async function pair(source: Page, guest: Page, url: Discovery) {
    const pages = [source, guest];
    const invitation = await source.evaluate(url => window.networkAdmission.start(url), url);
    expect(invitation.length).toBeLessThanOrEqual(256);
    await guest.evaluate(({ url, text }) => window.networkAdmission.start(url, text), { url, text: invitation });
    const codes = await Promise.all(pages.map(async page => {
        await page.waitForFunction(() => {
            const { code, error } = window.networkAdmission.state;
            return !!(code || error);
        });
        return page.evaluate(() => window.networkAdmission.state.code);
    }));
    expect(/^[0-9A-F]{10}$/.test(codes[0])).toBe(true);
    expect(codes[1] === codes[0]).toBe(true);
    await source.evaluate(() => window.networkAdmission.accept());
    await Promise.all(pages.map(async page => {
        await page.waitForFunction(() => {
            const { complete, error } = window.networkAdmission.state;
            return !!(complete || error);
        });
        expect(await page.evaluate(() => window.networkAdmission.state.error)).toBe('');
    }));
    return invitation;
}

export async function exerciseCatalog(pages: Page[], url: Discovery, report: (step: string) => void = () => {}) {
    const [admin, owner, later] = pages;
    async function invite(guest: Page) {
        await pair(admin, guest, url);
        await Promise.all([admin, guest].map(async page => {
            await page.reload();
            await page.evaluate(async url => { await window.networkAdmission.finish(url, false); }, url);
            await page.evaluate(() => window.networkAdmission.retire());
            await page.reload();
        }));
    }
    type Action = Parameters<typeof networkAdmission.catalog>[2];
    async function run(page: Page, joined: number, action: Action = 'exchange') {
        const result = await page.evaluate(args => window.networkAdmission.catalog(...args), [url, joined, action] as const);
        if (action === 'exchange') {
            if (typeof url !== 'string' && result.connections.length === 2) {
                expect(result.connections).toEqual(['initial', 'bundled']);
                report('catalog connected on its one retry before sending data');
            } else {
                expect(result.connections).toEqual(['initial']);
            }
        }
        return result;
    }
    await invite(owner);
    report('first editor paired and reloaded');
    const first = await run(owner, 1, 'publish');
    const lost = await Promise.allSettled([run(admin, 2, 'interrupt'), run(owner, 1)]);
    expect(lost.map(result => result.status)).toEqual(['rejected', 'rejected']);
    await Promise.all([admin.reload(), owner.reload()]);
    for (const result of await Promise.all([run(admin, 2), run(owner, 1)])) {
        expect(result).toMatchObject({ ids: first.ids, writes: 0, sent: 0 });
        expect(result.frames.filter(op => op !== 'end')).toEqual(['roster', 'head', 'confirmed']);
    }
    report('lost confirmation recovered without a repeated write or transmission');
    const [published, replacement] = await Promise.all([run(admin, 2, 'publish'), run(owner, 1, 'replace')]);
    const [a, b] = await Promise.all([run(admin, 2), run(owner, 1)]);
    expect(a).toMatchObject({ sent: 2, writes: 1 });
    expect(b).toMatchObject({ sent: 2, writes: 1, ids: a.ids });
    expect(a.ids).toHaveLength(4);
    expect(a.ids).toEqual(expect.arrayContaining(replacement.ids));
    expect(a.ids).not.toContain(first.ids[0]);
    report('concurrent catalog edits converged and removed the superseded share');
    await owner.close();
    await invite(later);
    const [forwarder, newcomer] = await Promise.all([run(admin, 3), run(later, 1)]);
    expect(forwarder).toMatchObject({ sent: 5, writes: 0 });
    expect(newcomer).toMatchObject({ sent: 0, ids: a.ids, owners: a.owners, writes: 1 });
    expect(newcomer.owners.filter(owner => owner === first.owners[0])).toHaveLength(2);
    report('new editor received four current shares and one withdrawal while the original editor was offline');
    return [...published.ids, ...a.ids, ...a.owners];
}
