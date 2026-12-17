import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { networkAdmission } from '../../extensions/device-sync/tests/revision-admission-fixture';
import { relay } from './loopback-relay';
import { startLoopbackStun } from './loopback-stun';
import { revisionFixture } from './revision-fixture';

declare global {
    interface Window { networkAdmission: typeof networkAdmission }
}

const load = revisionFixture('admission');

async function pair(source: Page, guest: Page, url: string) {
    const pages = [source, guest];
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
    return invitation;
}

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
            const invitation = await pair(source, guest, url);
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
                    kind: 'network-admission/2', local, peer, role: 'member', expiry: Date.now() + 50000,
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
                    kind: 'network-admission/2', local, peer: { key: next.publicKey, secret: nonce() },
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

test('a member missing a join can learn it from a peer and reach the newcomer with both introducers offline',
    { tag: '@membership-transfer' }, async ({ browser, playwright }) => {
        test.setTimeout(160_000);
        const discovery = relay();
        const phone = test.info().project.metadata.webkitReceiver ? await playwright.webkit.launch() : undefined;
        const contexts: BrowserContext[] = [];
        let stun: Awaited<ReturnType<typeof startLoopbackStun>> | undefined;
        try {
            stun = await startLoopbackStun();
            const url = stun.url;
            // Use separate browser profiles. Each pairing starts with an empty guest.
            for (const engine of [browser, phone ?? browser, browser, browser]) {
                const context = await engine.newContext({ serviceWorkers: 'block',
                    ...(engine === phone ? playwright.devices['iPhone 13'] : {}) });
                contexts.push(context);
                await discovery.install(context);
            }
            async function open(index: number) {
                const page = await contexts[index].newPage();
                await load(page);
                return page;
            }
            const invite = async (index: number) => {
                const a = await open(0), guest = await open(index);
                await pair(a, guest, url);
                const pages = [a, guest];
                for (const page of pages) await page.reload();
                const heads = await Promise.all(pages.map(page => page.evaluate(async url => {
                    const result = await window.networkAdmission.finish(url, false);
                    if (typeof result === 'string') throw Error('Unexpected interruption');
                    return { count: result.count, digest: result.digest };
                }, url)));
                expect(heads[0].count).toBe(index + 1);
                expect(heads[1]).toEqual(heads[0]);
                for (const page of pages) {
                    await page.evaluate(() => window.networkAdmission.retire());
                    await page.close();
                }
                return heads[0].digest;
            };
            // Only these two pages are running. Resolve contacts exclusively
            // from this profile. The numbers select members by joining epoch.
            const update = async (from: number, to: number, digest: string, writes: number) => {
                const source = await open(from), guest = await open(to);
                const [a, b] = await Promise.all([
                    source.evaluate(([url, id]) => window.networkAdmission.reconcile(url, id, 'offer'), [url, to + 1] as const),
                    guest.evaluate(([url, id]) => window.networkAdmission.reconcile(url, id, 'request'), [url, from + 1] as const)
                ]);
                expect(a).toMatchObject({ digest, writes: 0 });
                expect(b).toMatchObject({ epoch: a.epoch, count: a.count, digest, writes });
                await Promise.all([source.close(), guest.close()]);
            };
            await invite(1);
            const three = await invite(2);
            await update(0, 1, three, 1);
            await update(1, 2, three, 0);
            const four = await invite(3);
            await update(0, 2, four, 1);
            await update(2, 1, four, 1);
            await update(1, 3, four, 0);
            await update(3, 1, four, 0);
            const admin = await open(0);
            const removed = await admin.evaluate(url => window.networkAdmission.reconcile(url, 4, 'remove'), url);
            expect(removed).toMatchObject({ epoch: 5, count: 3, writes: 1 });
            await admin.close();
            await update(0, 2, removed.digest, 1);
            await update(2, 1, removed.digest, 1);
            const b = await open(1);
            await expect(b.evaluate(url => window.networkAdmission.reconcile(url, 4, 'offer'), url))
                .rejects.toThrow('unknown peer');
        } finally {
            stun?.close();
            await Promise.all(contexts.map(context => context.close()));
            await phone?.close();
        }
    });

test('one channel reconciles two catalogs, including stops and a lost confirmation after restart',
    { tag: '@membership-transfer' }, async ({ browser, playwright }) => {
        test.setTimeout(150_000);
        const announcements: string[] = [];
        const discovery = relay(payload => { announcements.push(payload); return false; });
        const phone = test.info().project.metadata.webkitReceiver ? await playwright.webkit.launch() : undefined;
        const contexts: BrowserContext[] = [];
        const stun = await startLoopbackStun();
        try {
            const url = stun.url;
            for (const engine of [browser, phone ?? browser, browser]) {
                const context = await engine.newContext({ serviceWorkers: 'block',
                    ...(engine === phone ? playwright.devices['iPhone 13'] : {}) });
                contexts.push(context);
                await discovery.install(context);
            }
            const pages = await Promise.all(contexts.map(async context => {
                const page = await context.newPage();
                await load(page);
                return page;
            }));
            const [admin, owner, later] = pages;
            async function invite(guest: Page) {
                await pair(admin, guest, url);
                await Promise.all([admin, guest].map(async page => {
                    await page.reload();
                    await page.evaluate(url => window.networkAdmission.finish(url, false), url);
                    await page.evaluate(() => window.networkAdmission.retire());
                    await page.reload();
                }));
            }
            type Action = Parameters<typeof networkAdmission.catalog>[2];
            function run(page: Page, joined: number, action: Action = 'exchange') {
                return page.evaluate(args => window.networkAdmission.catalog(...args), [url, joined, action] as const);
            }
            await invite(owner);
            const first = await run(owner, 1, 'publish');
            const lost = await Promise.allSettled([run(admin, 2, 'interrupt'), run(owner, 1)]);
            expect(lost.map(result => result.status)).toEqual(['rejected', 'rejected']);
            await Promise.all([admin.reload(), owner.reload()]);
            for (const result of await Promise.all([run(admin, 2), run(owner, 1)])) {
                expect(result).toMatchObject({ ids: first.ids, writes: 0, rooms: 1, sent: 0 });
                expect(result.frames.filter(op => op !== 'end')).toEqual(['roster', 'head', 'confirmed']);
            }
            const [published, replacement] = await Promise.all([run(admin, 2, 'publish'), run(owner, 1, 'replace')]);
            const [a, b] = await Promise.all([run(admin, 2), run(owner, 1)]);
            expect(a).toMatchObject({ sent: 2, rooms: 1, writes: 1 });
            expect(b).toMatchObject({ sent: 2, rooms: 1, writes: 1, ids: a.ids });
            expect(a.ids).toHaveLength(4);
            expect(a.ids).toEqual(expect.arrayContaining(replacement.ids));
            expect(a.ids).not.toContain(first.ids[0]);
            await owner.close();
            await invite(later);
            const [forwarder, newcomer] = await Promise.all([run(admin, 3), run(later, 1)]);
            expect(forwarder).toMatchObject({ sent: 5, writes: 0, rooms: 1 });
            expect(newcomer).toMatchObject({ sent: 0, ids: a.ids, owners: a.owners, writes: 1, rooms: 1 });
            expect(newcomer.owners.filter(owner => owner === first.owners[0])).toHaveLength(2);
            for (const id of [...published.ids, ...a.ids, ...a.owners]) {
                expect(announcements.join('')).not.toContain(id);
            }
        } finally {
            stun.close();
            await Promise.all(contexts.map(context => context.close()));
            await phone?.close();
        }
    });

test('a long absence requires the original administrator and a lost recovery receipt needs no second write',
    { tag: '@membership-transfer' }, async ({ browser, playwright }) => {
        test.setTimeout(130_000);
        const discovery = relay();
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
            const [admin, guest] = pages;
            await Promise.all(pages.map(load));
            await pair(admin, guest, url);
            await Promise.all(pages.map(async page => {
                await page.evaluate(url => window.networkAdmission.finish(url, false), url);
                await page.evaluate(() => window.networkAdmission.retire());
            }));
            await guest.close();
            const digest = await admin.evaluate(() => window.networkAdmission.advance(9));
            await admin.close();
            // Every attempt starts with new pages, no test-provided contact
            // or checkpoint and no temporary invitation on either side.
            const attempt = async (recover: boolean, interrupt = false) => Promise.all(contexts.map(async (context, i) => {
                const page = await context.newPage();
                try {
                    await load(page);
                    return await page.evaluate(async ({ url, i, recover, interrupt }) => {
                        const action = recover ? 'recover' : i === 0 ? 'offer' : 'request';
                        try { return await window.networkAdmission.reconcile(url, 2 - i, action, i === 1 && interrupt); }
                        catch (error) { return (error as Error).message; }
                    }, { url, i, recover, interrupt });
                } finally { await page.close(); }
            }));
            expect(await attempt(false)).toEqual(['network history unavailable', 'roster link closed']);
            expect(await attempt(true, true)).toEqual(['roster recovery link closed', 'roster recovery link aborted']);
            const same = { digest, epoch: 20, count: 2, writes: 0 };
            expect(await attempt(false)).toEqual([{ ...same, generation: 20 }, { ...same, generation: 2 }]);
            const next = await contexts[0].newPage();
            await load(next);
            const later = await next.evaluate(() => window.networkAdmission.advance(9));
            await next.close();
            expect(await attempt(true)).toEqual([
                { ...same, digest: later, epoch: 38, generation: 38 },
                { ...same, digest: later, epoch: 38, generation: 3, writes: 1 }
            ]);
        } finally {
            stun?.close();
            await Promise.all(contexts.map(context => context.close()));
            await phone?.close();
        }
    });

test('damaged discovery keys and stale profiles fail before opening a transport', async ({ page }) => {
    await load(page);
    const result = await page.evaluate(async () => {
        const { open, allow, failure, nonce, signer, openNetwork, networkStorage, proveNetworkMember } = window.revisionTest;
        const { initialize, device, browserAdmissions, generateDiscoveryKeys, networkContact, reconcileMembers } =
            window.networkAdmission;
        await initialize({ empty: true });
        const issuer = await open('issuer'), cache = await open(), otherTab = await open();
        try {
            const a = await signer(), b = await device(cache), c = await signer();
            const pin = { networkId: nonce(), adminKey: a.publicKey };
            const admin = await openNetwork(pin, a, networkStorage(issuer.db, pin.networkId), allow, 'create');
            const records = browserAdmissions(cache.db, b.publicKey, allow);
            const id = await records.stage({
                kind: 'network-admission/2', local: b.publicKey, peer: { key: a.publicKey, secret: nonce() },
                role: 'member', expiry: Date.now() + 60000, commitment: nonce()
            });
            await records.confirm(id);
            const lease = await records.approved(id);
            const { discovery } = lease;
            if (!discovery) throw Error('Missing discovery keys');
            const extra = await generateDiscoveryKeys();
            const base = await admin.changeMembers([...admin.roster.list.members,
                await proveNetworkMember(pin, b, 2, 'member', discovery.publicKey),
                await proveNetworkMember(pin, c, 2, 'member', extra.publicKey)]);
            const contact = { adminKey: a.publicKey, recipient: b.publicKey, secret: nonce(), discovery };
            const guarded = networkStorage(cache.db, pin.networkId, { ...lease, contact });
            const first = await openNetwork(pin, b, guarded, allow, { roster: base.list, digest: base.digest });
            first.close();
            const key = (await cache.keys()).find(k => Array.isArray(k) && k.includes('admission-contact'));
            if (!key) throw Error('Missing contact');
            const [original] = await cache.values(IDBKeyRange.only(key)) as (typeof contact)[];
            await cache.edit(store => store.put({ ...original, discovery: {
                ...discovery, privateKey: extra.privateKey
            } }, key));
            const broken = await failure(guarded.read());
            await records.discard(id);
            const current = await openNetwork(pin, b, networkStorage(cache.db, pin.networkId), allow);
            let attempts = 0;
            const connect = () => reconcileMembers(cache.db, current, {
                identity: b, current: allow, signal: new AbortController().signal,
                transport: { open() { attempts++; throw Error('Unexpected transport'); } },
                network: { relays: ['wss://relay.example.org'], stun: [] }
            }, c.publicKey, 'request');
            const damaged = await failure(connect());
            await cache.edit(store => store.put({ ...original, discovery: undefined }, key));
            const missing = await failure(connect());
            await cache.edit(store => store.put(original, key));
            const resolved = await networkContact(cache.db, current, c.publicKey);
            const restored = resolved.key === c.publicKey && resolved.secret !== contact.secret;
            const changed = await admin.changeMembers(base.list.members.filter(m => m.deviceId !== c.publicKey));
            const sibling = await openNetwork(pin, b, networkStorage(otherTab.db, pin.networkId), allow);
            await sibling.acceptRoster(changed.list);
            const stale = await failure(connect());
            const removed = await failure(networkContact(otherTab.db, sibling, c.publicKey));
            admin.close();
            current.close();
            sibling.close();
            return { protectedKey: !original.discovery.privateKey.extractable,
                broken, damaged, missing, restored, stale, removed, attempts };
        } finally { issuer.db.close(); cache.db.close(); otherTab.db.close(); }
    });
    expect(result).toEqual({
        protectedKey: true, broken: 'discovery key mismatch', damaged: 'discovery key mismatch',
        missing: 'missing discovery key', restored: true, stale: 'network changed',
        removed: 'unauthorized network peer', attempts: 0
    });
});
