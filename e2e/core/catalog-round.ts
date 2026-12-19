import { expect, type Page } from '@playwright/test';
import type { networkAdmission } from '../../extensions/keewebx-mesh/tests/revision-admission-fixture';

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
    const live = typeof url !== 'string';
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
    let history: Awaited<ReturnType<typeof networkAdmission.seedLocalEdit>> | undefined;
    async function run(page: Page, joined: number, action: Action = history?.branch ? 'history' : 'exchange') {
        const result = await page.evaluate(args => window.networkAdmission.catalog(...args),
            [url, joined, action, page === admin ? history : undefined] as const);
        if (live) expect(result.copies).toBe(result.ids.length);
        if (action === 'exchange' || action === 'history' || action === 'resume') {
            if (live && result.connections.length === 2) {
                expect(result.connections).toEqual(['initial', 'bundled']);
                report('catalog connected on its one retry before sending data');
            } else {
                expect(result.connections).toEqual(['initial']);
            }
        }
        return result;
    }
    type Result = Awaited<ReturnType<typeof run>>;
    function sameShares(actual: Result, expected: Result) {
        // Report counts and equality only, keeping identifiers out of failures.
        expect(actual.ids.length).toBe(expected.ids.length);
        expect(actual.ids.every((id, i) => id === expected.ids[i] && actual.owners[i] === expected.owners[i])).toBe(true);
    }
    function transfers(result: Result, sent: number, received: number,
        { repaired = 0, historySent = 0, historyReceived = 0 } = {}) {
        if (!live) return;
        expect(result.repaired).toBe(repaired);
        expect(result.historySent).toBe(historySent);
        expect(result.historyReceived).toBe(historyReceived);
        const count = (name: string) => result.frames.filter(frame => frame === name).length;
        expect(count('inventory')).toBe(1);
        expect(count('offers')).toBe(1);
        expect(count('revision')).toBe(sent);
        expect(count('snapshot')).toBe(sent);
        expect(count('stored')).toBe(received);
        expect(count('ancestor')).toBe(historySent);
        expect(count('fetch')).toBe(historyReceived);
        expect(count('description')).toBe(historySent);
        expect(count('describe')).toBe(historyReceived);
    }
    await invite(owner);
    report('first editor paired and reloaded');
    const first = await run(owner, 1, 'publish');
    const lost = await Promise.allSettled([run(admin, 2, 'interrupt'), run(owner, 1)]);
    expect(lost.map(result => result.status)).toEqual(['rejected', 'rejected']);
    await Promise.all([admin.reload(), owner.reload()]);
    if (live) {
        history = await admin.evaluate(url => window.networkAdmission.seedLocalEdit(url), url);
        report('saved one local edit with a missing parent after the interrupted confirmation');
    }
    const [recovered, source] = await Promise.all([run(admin, 2), run(owner, 1)]);
    for (const result of [recovered, source]) {
        sameShares(result, first);
        expect(result.writes).toBe(0);
        expect(result.sent).toBe(0);
        const control = live ? result.frames.slice(0, 3) : result.frames.filter(op => op !== 'end');
        expect(control).toEqual(['roster', 'head', 'confirmed']);
    }
    transfers(recovered, 0, 2, { repaired: 1 });
    transfers(source, 2, 0);
    report('lost confirmation recovered without replaying catalog events');
    if (history) {
        report('recovered two initial versions and repaired one history without replacing the local edit');
        const offer = await owner.evaluate(url => window.networkAdmission.publishBranch(url), url);
        history = await admin.evaluate(args => window.networkAdmission.seedBranch(...args), [history, offer] as const);
        const cut = await Promise.allSettled([run(admin, 2, 'interrupt-history'), run(owner, 1)]);
        expect(cut.map(result => result.status)).toEqual(['rejected', 'rejected']);
        expect(cut[0].status === 'rejected' && String(cut[0].reason).includes('catalog phase=fetch')).toBe(true);
        await Promise.all([admin.reload(), owner.reload()]);
        const [resumed, provider] = await Promise.all([run(admin, 2, 'resume'), run(owner, 1)]);
        for (const result of [resumed, provider]) {
            sameShares(result, first);
            expect(result.sent).toBe(0);
            expect(result.writes).toBe(0);
        }
        transfers(resumed, 0, 0, { repaired: 2, historyReceived: 1 });
        transfers(provider, 0, 0, { historySent: 1 });
        report('resumed after one durable ancestor and fetched only the remaining version, leaving the sibling behind');
    }
    const [published, replacement] = await Promise.all([run(admin, 2, 'publish'), run(owner, 1, 'replace')]);
    const [a, b] = await Promise.all([run(admin, 2), run(owner, 1)]);
    for (const result of [a, b]) {
        expect(result.sent).toBe(2);
        expect(result.writes).toBe(1);
    }
    transfers(a, 2, 1);
    transfers(b, 1, 2);
    sameShares(b, a);
    expect(a.ids.length).toBe(4);
    expect(replacement.ids.every(id => a.ids.includes(id))).toBe(true);
    expect(a.ids.includes(first.ids[0])).toBe(false);
    report('concurrent catalog edits converged and removed the superseded share');
    await owner.close();
    await invite(later);
    const [forwarder, newcomer] = await Promise.all([run(admin, 3), run(later, 1)]);
    expect(forwarder.sent).toBe(5);
    expect(forwarder.writes).toBe(0);
    expect(newcomer.sent).toBe(0);
    expect(newcomer.writes).toBe(1);
    sameShares(newcomer, a);
    expect(newcomer.owners.filter(owner => owner === first.owners[0]).length).toBe(2);
    transfers(forwarder, 4, 0);
    transfers(newcomer, 0, 4);
    if (live) report('reopened the local edit and its parent after withdrawal without another repair');
    report('new editor received four current shares and one withdrawal while the original editor was offline');
    if (live) {
        async function replay(expected: Result) {
            await Promise.all([admin.reload(), later.reload()]);
            const [hub, replica] = await Promise.all([run(admin, 3), run(later, 1)]);
            sameShares(hub, a);
            sameShares(replica, expected);
            for (const result of [hub, replica]) {
                expect(result.writes).toBe(0);
                expect(result.sent).toBe(0);
                transfers(result, 0, 0);
            }
        }
        await replay(newcomer);
        report('reopened all four forwarded copies without retransmitting snapshots');
        const removed = await run(later, 1, 'remove');
        expect(removed.copies).toBe(3);
        expect(removed.ids.every((id, i) => id === newcomer.ids[i + 1])).toBe(true);
        await replay(removed);
        report('local removal survived reload and reconciliation while the forwarder retained all four copies');
    }
    return [...published.ids, ...a.ids, ...a.owners];
}
