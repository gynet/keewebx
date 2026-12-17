import { expect, test, type BrowserContext } from '@playwright/test';
import type { networkAdmission } from '../../extensions/device-sync/tests/revision-admission-fixture';
import { relay } from './loopback-relay';
import { startLoopbackStun } from './loopback-stun';
import { revisionFixture } from './revision-fixture';

declare global {
    interface Window { networkAdmission: typeof networkAdmission }
}

const load = revisionFixture('admission');

test('empty profiles join a network with one invitation and resume after losing the installation receipt',
    { tag: '@membership-transfer' }, async ({ browser, playwright }) => {
        test.setTimeout(100_000);
        const announcements: string[] = [];
        const discovery = relay(payload => { announcements.push(payload); return false; });
        const phone = test.info().project.metadata.webkitReceiver ? await playwright.webkit.launch() : undefined;
        const contexts: BrowserContext[] = [];
        let stun: Awaited<ReturnType<typeof startLoopbackStun>> | undefined;
        try {
            stun = await startLoopbackStun();
            const url = stun.url;
            for (const engine of [browser, phone ?? browser]) {
                const context = await engine.newContext({ serviceWorkers: 'block',
                    ...(engine === phone ? playwright.devices['iPhone 13'] : {}) });
                contexts.push(context);
                await discovery.install(context);
            }
            const pages = await Promise.all(contexts.map(context => context.newPage()));
            await Promise.all(pages.map(load));
            // Only the invitation crosses between profiles outside of WebRTC.
            const [source, guest] = pages;
            const invitation = await source.evaluate(url => window.networkAdmission.start(url), url);
            expect(invitation.length).toBeLessThanOrEqual(256);
            await guest.evaluate(([url, text]) => window.networkAdmission.start(url, text), [url, invitation]);
            const codes = await Promise.all(pages.map(async page => {
                await page.waitForFunction(() => {
                    const { code, error } = window.networkAdmission.state;
                    return !!(code || error);
                });
                return page.evaluate(() => window.networkAdmission.state.code);
            }));
            expect(codes[0]).toMatch(/^[0-9A-F]{10}$/);
            expect(codes[1]).toBe(codes[0]);
            await source.evaluate(() => window.networkAdmission.accept());
            await Promise.all(pages.map(async page => {
                await page.waitForFunction(() => {
                    const { complete, error } = window.networkAdmission.state;
                    return !!(complete || error);
                });
                expect(await page.evaluate(() => window.networkAdmission.state.error)).toBe('');
            }));
            const resume = async (interrupt: boolean) => {
                await Promise.all(pages.map(page => page.reload()));
                return Promise.all(pages.map(page => page.evaluate(({ url, interrupt }) =>
                    window.networkAdmission.finish(url, interrupt), { url, interrupt })));
            };
            expect(await resume(true)).toEqual(['network admission link closed', 'network admission link aborted']);
            const [admin, member] = await resume(false);
            if (typeof admin === 'string' || typeof member === 'string') throw Error('Admission did not resume');
            expect(admin).toMatchObject({ generation: 2, count: 2, shares: 0, epoch: 2 });
            expect(member).toMatchObject({ generation: 1, count: 2, shares: 0, epoch: 2, digest: admin.digest });
            const afterExpiry = new Date(Date.now() + 11 * 60_000);
            await Promise.all(pages.map(async page => {
                await page.clock.setFixedTime(afterExpiry);
                await page.reload();
            }));
            expect(await Promise.all(pages.map(page => page.evaluate(url =>
                window.networkAdmission.reconnect(url), url)))).toEqual([2, 1]);
            expect(announcements.length).toBeGreaterThan(0);
            for (const value of [invitation, ...admin.privateValues, ...member.privateValues]) {
                expect(announcements.join('').includes(value)).toBe(false);
            }
        } finally {
            stun?.close();
            await Promise.all(contexts.map(context => context.close()));
            await phone?.close();
        }
    });

test('unconfirmed, canceled and expired network attempts cannot authorize a write from a stale tab',
    async ({ page }) => {
        await page.clock.install();
        await load(page);
        const first = await page.evaluate(async () => {
            const { initialize, browserAdmissions, device } = window.networkAdmission;
            const { open, allow, nonce, signer, networkStorage, openNetwork, failure } = window.revisionTest;
            const { key: local } = await initialize({ empty: true });
            const cache = await open();
            const other = await open();
            try {
                const here = browserAdmissions(cache.db, local, allow);
                const elsewhere = browserAdmissions(other.db, local, allow);
                const peer = { key: (await signer()).publicKey, secret: nonce() };
                const stage = () => here.stage({
                    kind: 'network-admission/1', local, peer, role: 'member', expiry: Date.now() + 50000,
                    commitment: nonce()
                });
                const id = await stage();
                const hidden = await here.pending();
                const incomplete = await failure(here.approved(id));
                await here.confirm(id);
                const refused = await failure(elsewhere.confirm(id));
                const lease = await here.approved(id);
                const owner = await device(cache);
                const pin = { networkId: nonce(), adminKey: local };
                const anchored = networkStorage(cache.db, pin.networkId, lease);
                const admin = await openNetwork(pin, owner, anchored, allow, 'create');
                await elsewhere.discard(id);
                const canceled = await failure(admin.changeMembers(admin.roster.list.members));
                const existing = await networkStorage(other.db, pin.networkId).read();
                await here.confirm(await stage());
                return { hidden, incomplete, refused, canceled, generation: existing?.generation,
                    count: (await here.pending()).length };
            } finally { cache.db.close(); other.db.close(); }
        });
        expect(first).toEqual({
            hidden: [], incomplete: 'pairing incomplete', refused: 'already confirmed',
            canceled: 'unknown admission', generation: 1, count: 1
        });
        await page.clock.fastForward(60000);
        const rest = await page.evaluate(async () => {
            const { browserAdmissions, device } = window.networkAdmission;
            const { open, allow } = window.revisionTest;
            const cache = await open();
            try {
                const records = browserAdmissions(cache.db, (await device(cache)).publicKey, allow);
                const count = (await records.pending()).length;
                const remaining = (await cache.keys()).filter(k =>
                    Array.isArray(k) && k[0] === 'device-sync-admission').length;
                return { count, remaining };
            } finally { cache.db.close(); }
        });
        expect(rest).toEqual({ count: 0, remaining: 0 });
    });

test('roster and contact commit together and a damaged contact cannot be acknowledged as installed',
    async ({ page }) => {
        await load(page);
        const result = await page.evaluate(async () => {
            const { initialize, browserAdmissions, device } = window.networkAdmission;
            const { open, allow, nonce, signer, networkStorage, openNetwork, failure, proveNetworkMember } = window.revisionTest;
            const { key: local } = await initialize({ empty: true });
            const cache = await open();
            try {
                const owner = await device(cache);
                const pin = { networkId: nonce(), adminKey: local };
                const next = await signer();
                const records = browserAdmissions(cache.db, local, allow);
                const id = await records.stage({
                    kind: 'network-admission/1', local, peer: { key: next.publicKey, secret: nonce() },
                    role: 'member', expiry: Date.now() + 60000, commitment: nonce()
                });
                await records.confirm(id);
                const lease = await records.approved(id);
                const contact = { adminKey: local, recipient: next.publicKey, secret: nonce() };
                const plain = networkStorage(cache.db, pin.networkId);
                const secured = networkStorage(cache.db, pin.networkId, { ...lease, contact });
                const initial = await openNetwork(pin, owner, plain, allow, 'create');
                const members = [...initial.roster.list.members, await proveNetworkMember(pin, next, 2)];
                initial.close();
                const admin = await openNetwork(pin, owner, secured, allow);
                let checks = 0;
                const rollback = await failure(admin.changeMembers(members, () => {
                    if (++checks > 2) throw Error('late cancellation');
                }));
                const noContact = !(await cache.keys()).some(k => Array.isArray(k) && k.includes('admission-contact'));
                const generation = (await plain.read())?.generation;
                await admin.changeMembers(members);
                const key = (await cache.keys()).find(k => Array.isArray(k) && k.includes('admission-contact'));
                if (!key) throw Error('Missing admission contact');
                const [stored] = await cache.values(IDBKeyRange.only(key)) as { secret: string }[];
                await cache.edit(store => store.put({ ...stored, secret: nonce() }, key));
                const damaged = await failure(secured.read());
                return { rollback, noContact, generation, damaged };
            } finally { cache.db.close(); }
        });
        expect(result).toEqual({
            rollback: 'late cancellation', noContact: true, generation: 1, damaged: 'admission contact readback'
        });
    });
