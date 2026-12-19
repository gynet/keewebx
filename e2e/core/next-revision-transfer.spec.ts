import { expect, test, type BrowserContext } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import * as kdbx from '../../core/db/lib';
import { argon2 } from '../../core/db/test/test-support/argon2';
import type { revisionTransfer } from '../../extensions/keewebx-mesh/tests/revision-transfer-fixture';
import { relay } from './loopback-relay';
import { startLoopbackStun } from './loopback-stun';
import { revisionFixture } from './revision-fixture';

declare global {
    interface Window { revisionTransfer: typeof revisionTransfer }
}

const load = revisionFixture('transfer');

const scenarios = {
    retry: 'after a lost storage receipt both profiles reload and confirm without resending the file',
    revoke: 'an offline member records its removal once and keeps its existing encrypted copy'
};
for (const action of ['retry', 'revoke'] as const) {
    test(scenarios[action], { tag: '@membership-transfer' }, async ({ browser, playwright }) => {
        kdbx.CryptoEngine.setArgon2Impl(argon2);
        const credentials = () => new kdbx.Credentials(kdbx.ProtectedValue.fromString('transfer test only'));
        const db = kdbx.Kdbx.create(credentials(), 'Storage test');
        const entry = db.createEntry(db.getDefaultGroup());
        entry.fields.set('Title', 'Multi-chunk transfer');
        entry.binaries.set('proof.bin', await db.createBinary(new Uint8Array(randomBytes(130000)).buffer));
        const original = Buffer.from(await db.save());
        const size = original.length;
        const discovery = relay();
        const phone = test.info().project.metadata.webkitReceiver ? await playwright.webkit.launch() : undefined;
        let stun: Awaited<ReturnType<typeof startLoopbackStun>> | undefined;
        const contexts: BrowserContext[] = [];
        try {
            stun = await startLoopbackStun();
            const stunUrl = stun.url;
            for (let i = 0; i < 2; i++) {
                const receiver = i === 1 && phone;
                const context = await (receiver || browser).newContext({
                    ...(receiver ? playwright.devices['iPhone 13'] : {}),
                    serviceWorkers: 'block'
                });
                contexts.push(context);
                await discovery.install(context);
            }
            const pages = await Promise.all(contexts.map(context => context.newPage()));
            await Promise.all(pages.map(load));
            const peers = await Promise.all(pages.map(page => page.evaluate(() => window.revisionTransfer.initialize())));
            const connection = (i: number) => ({
                peer: peers[1 - i].key, secret: peers[0].secret, publish: i === 0, stun: stunUrl
            });
            const enroll = (interrupt: boolean) => Promise.all(pages.map((page, i) =>
                page.evaluate(options => window.revisionTransfer.enroll(options), { ...connection(i), interrupt })));
            let previousDigest: string | undefined;
            if (action === 'retry') {
                const [unconfirmed, interrupted] = await enroll(true);
                expect(interrupted.outcome).toBe('enrollment link aborted');
                expect(unconfirmed.outcome).toBe('enrollment link closed');
                expect(interrupted.digest).toBe(unconfirmed.digest);
                previousDigest = unconfirmed.digest;
                await Promise.all(pages.map(page => page.reload()));
            }
            const [owner, member] = await enroll(false);
            expect(owner.epoch).toBe(2);
            if (previousDigest) expect(owner.digest).toBe(previousDigest);
            expect(owner.outcome).toBe(owner.digest);
            expect(member).toEqual(owner);
            const transfer = (first: boolean) => Promise.all(pages.map((page, i) =>
                page.evaluate(options => window.revisionTransfer.run(options), {
                    ...connection(i), first,
                    payload: first && i === 0 ? original.toString('base64') : undefined
                })));
            const [sender, receiver] = await transfer(true);
            expect(sender).toMatchObject({ sent: ['offer', 'snapshot'], pending: 1, size, confirmed: false });
            expect(receiver).toMatchObject({
                sent: ['send', 'stored'], pending: 0, versions: 1, revision: sender.revision, size
            });
            expect(receiver.result).toBe('revision link aborted');
            if (action === 'retry') {
                await Promise.all(pages.map(page => page.reload()));
                const [retry, recovered] = await transfer(false);
                expect(retry).toMatchObject({ attempts: 2, sent: ['offer', 'end'], pending: 0, revision: sender.revision, confirmed: true });
                expect(recovered).toMatchObject({ sent: ['stored'], versions: 1, revision: sender.revision, size });
            } else {
                await pages[1].close();
                const removed = await pages[0].evaluate(peer => window.revisionTransfer.revoke(peer), peers[1].key);
                expect(removed).toEqual({ epoch: 3, pending: 3, uploads: 0, selection: 'access denied' });
                await pages[0].reload();
                pages[1] = await contexts[1].newPage();
                await load(pages[1]);
                const notify = (interrupt: boolean) => Promise.all(pages.map((page, i) =>
                    page.evaluate(options => window.revisionTransfer.notice(options), { ...connection(i), interrupt })));
                const [waiting, removedLocally] = await notify(true);
                expect(waiting).toMatchObject({ result: 'revocation link closed', pending: true });
                expect(removedLocally).toMatchObject({ result: 'revocation link aborted', active: false, withdrawn: 3 });
                await Promise.all(pages.map(page => page.reload()));
                const [complete, confirmed] = await notify(false);
                expect(complete).toMatchObject({ result: true, pending: false });
                expect(confirmed).toMatchObject({ result: 3, active: false, withdrawn: 3 });
                const blocked = await pages[0].evaluate(options =>
                    window.revisionTest.failure(window.revisionTransfer.run({ ...options, first: false })), connection(0));
                expect(blocked).toBe('access denied');
            }
            const encoded = await pages[1].evaluate(id => window.revisionTransfer.readBack(id), sender.revision);
            const bytes = Buffer.from(encoded, 'base64');
            expect(bytes.equals(original)).toBe(true);
            const reopened = await kdbx.Kdbx.load(new Uint8Array(bytes).buffer, credentials());
            const [saved] = reopened.getDefaultGroup().entries;
            expect(saved.uuid.id).toBe(entry.uuid.id);
            expect(saved.fields.get('Title')).toBe('Multi-chunk transfer');
            expect(saved.binaries.has('proof.bin')).toBe(true);
        } finally {
            stun?.close();
            await Promise.all(contexts.map(context => context.close()));
            await phone?.close();
        }
    });
}

test('two introduced readers find each other after restart with the owner offline',
    { tag: '@membership-transfer' }, async ({ browser, playwright }) => {
        test.setTimeout(120_000);
        const announcements: string[] = [];
        const discovery = relay(content => { announcements.push(content); return false; });
        const phone = test.info().project.metadata.webkitReceiver ? await playwright.webkit.launch() : undefined;
        const contexts: BrowserContext[] = [];
        let stun: Awaited<ReturnType<typeof startLoopbackStun>> | undefined;
        try {
            stun = await startLoopbackStun();
            const stunUrl = stun.url;
            for (let i = 0; i < 3; i++) {
                const receiver = i === 2 && phone;
                const context = await (receiver || browser).newContext({
                    ...(receiver ? playwright.devices['iPhone 13'] : {}),
                    serviceWorkers: 'block'
                });
                contexts.push(context);
                await discovery.install(context);
            }
            const pages = await Promise.all(contexts.map(context => context.newPage()));
            await Promise.all(pages.map(load));
            const peers = await Promise.all(pages.map(page => page.evaluate(() => window.revisionTransfer.initialize())));
            const owner = peers[0].key;
            const connect = (reader: number) => [0, reader].map(i => ({
                page: pages[i], options: {
                    peer: i ? owner : peers[reader].key, secret: peers[reader].secret,
                    publish: !i, stun: stunUrl
                }
            }));
            const enroll = (reader: number) => Promise.all(connect(reader).map(({ page, options }) =>
                page.evaluate(input => window.revisionTransfer.enroll(input), { ...options, reader: true, interrupt: false })));
            const [first] = await enroll(1);
            const [second] = await enroll(2);
            expect([first.epoch, second.epoch]).toEqual([2, 3]);
            const refreshed = await Promise.all(connect(1).map(({ page, options }) =>
                page.evaluate(input => window.revisionTransfer.exchange(input), { ...options, task: 'refresh' as const })));
            expect(refreshed).toEqual([second.digest, second.digest]);
            const introduce = (reader: number, interrupt = false) => Promise.all(connect(reader).map(({ page, options }) =>
                page.evaluate(input => window.revisionTransfer.exchange(input), {
                    ...options, task: 'introduce' as const, interrupt,
                    other: options.publish ? peers[3 - reader].key : undefined
                })));
            const interrupted = await introduce(1, true);
            expect(interrupted).toEqual(['introduction link closed', 'introduction link aborted']);
            await Promise.all(pages.map(page => page.reload()));
            await introduce(1);
            await introduce(2);
            await contexts[0].close();
            const readers = pages.slice(1);
            await Promise.all(readers.map(page => page.reload()));
            const results = await Promise.all(readers.map(page =>
                page.evaluate(input => window.revisionTransfer.discover(input), { owner, stun: stunUrl })));
            expect(results.map(r => r.peer)).toEqual([peers[2].key, peers[1].key]);
            expect(results.every(r => r.digest === second.digest && r.grants === 0)).toBe(true);
            expect(results.flatMap(r => r.sent).sort()).toEqual(['end', 'present', 'seen']);
            expect(announcements.length).toBeGreaterThan(0);
            const privateValues = [first.digest, second.digest, ...peers.flatMap(p => [p.key, p.secret])];
            expect(announcements.some(text => privateValues.some(value => text.includes(value)))).toBe(false);
        } finally {
            stun?.close();
            await Promise.all(contexts.map(context => context.close()));
            await phone?.close();
        }
    });

test('an offline device catches up two network epochs after restart without an open vault or administrator',
    { tag: '@membership-transfer' }, async ({ browser, playwright }) => {
        test.setTimeout(100_000);
        const announcements: string[] = [];
        const discovery = relay(payload => { announcements.push(payload); return false; });
        const phone = test.info().project.metadata.webkitReceiver ? await playwright.webkit.launch() : undefined;
        const contexts: BrowserContext[] = [];
        let stun: Awaited<ReturnType<typeof startLoopbackStun>> | undefined;
        try {
            stun = await startLoopbackStun();
            const stunUrl = stun.url;
            for (const engine of [browser, phone ?? browser]) {
                const context = await engine.newContext({ serviceWorkers: 'block',
                    ...(engine === phone ? playwright.devices['iPhone 13'] : {}) });
                contexts.push(context);
                await discovery.install(context);
            }
            const pages = await Promise.all(contexts.map(context => context.newPage()));
            await Promise.all(pages.map(load));
            const peers = await Promise.all(pages.map(page =>
                page.evaluate(() => window.revisionTransfer.initialize({ empty: true }))));
            // Provision both devices at epoch 2. The authority lives only in
            // this setup page and is destroyed before the two peers reconnect.
            const authority = await browser.newContext({ serviceWorkers: 'block' });
            contexts.push(authority);
            const setup = await authority.newPage();
            await load(setup);
            const pin = await setup.evaluate(async () => {
                const { key: adminKey } = await window.revisionTransfer.initialize({ empty: true });
                return { networkId: window.revisionTest.nonce(), adminKey };
            });
            const proofs = await Promise.all(pages.map(page => page.evaluate(async pin => {
                const { open, proveNetworkMember } = window.revisionTest;
                const cache = await open();
                try { return await proveNetworkMember(pin, await window.revisionTransfer.device(cache), 2); }
                finally { cache.db.close(); }
            }, pin)));
            const { bootstrap, changes, digest } = await setup.evaluate(async ({ pin, proofs }) => {
                const { open, signer, proveNetworkMember, networkStorage, openNetwork, allow } = window.revisionTest;
                const cache = await open();
                const key = await window.revisionTransfer.device(cache);
                const admin = await openNetwork(pin, key, networkStorage(cache.db, pin.networkId), allow, 'create');
                const two = await admin.changeMembers([...admin.roster.list.members, ...proofs]);
                const extra = await proveNetworkMember(pin, await signer(), 3);
                const three = await admin.changeMembers([...two.list.members, extra]);
                const four = await admin.changeMembers(two.list.members);
                return { bootstrap: { roster: two.list, digest: two.digest },
                    changes: [three.list, four.list], digest: four.digest };
            }, { pin, proofs });
            await authority.close();
            await Promise.all(pages.map((page, i) => page.evaluate(async ({ pin, bootstrap, changes }) => {
                const { open, networkStorage, openNetwork, allow } = window.revisionTest;
                const cache = await open();
                const identity = await window.revisionTransfer.device(cache);
                const network = await openNetwork(pin, identity, networkStorage(cache.db, pin.networkId), allow, bootstrap);
                for (const list of changes) await network.acceptRoster(list);
                network.close();
                cache.db.close();
            }, { pin, bootstrap, changes: i ? [] : changes })));
            const refresh = (interrupt: boolean) => Promise.all(pages.map((page, index) =>
                page.evaluate(async ({ pin, peer, stun, interrupt, offer }) => {
                    const { open, networkStorage, openNetwork, allow, failure } = window.revisionTest;
                    const { device, trystero, dropReceipt, refreshNetwork } = window.revisionTransfer;
                    const cache = await open();
                    const identity = await device(cache);
                    const network = await openNetwork(pin, identity, networkStorage(cache.db, pin.networkId), allow);
                    const cancel = new AbortController();
                    const timer = setTimeout(() => cancel.abort(), 22000);
                    try {
                        const operation = refreshNetwork(network, {
                            identity, peer, signal: cancel.signal, current: allow,
                            network: { relays: ['wss://relay.example.org'], stun: [stun] },
                            transport: interrupt && !offer ? dropReceipt(cancel, 'installed') : trystero
                        }, offer ? 'offer' : 'request');
                        const outcome = interrupt ? await failure(operation) : await operation;
                        return { outcome, digest: network.roster.digest, epoch: network.roster.list.epoch,
                            generation: network.generation, shares: network.shares.length };
                    } finally {
                        clearTimeout(timer);
                        network.close();
                        cache.db.close();
                    }
                }, { pin, peer: { key: peers[1 - index].key, secret: peers[0].secret },
                    stun: stunUrl, interrupt, offer: index === 0 })));
            await Promise.all(pages.map(page => page.reload()));
            const [lost, installed] = await refresh(true);
            expect(lost.outcome).toBe('roster link closed');
            expect(installed).toEqual({ outcome: 'roster link aborted', epoch: 4, generation: 2, digest, shares: 0 });
            await Promise.all(pages.map(page => page.reload()));
            const [source, target] = await refresh(false);
            expect(target).toEqual({ ...installed, outcome: digest });
            expect(source).toEqual({ ...target, generation: 3 });
            expect(announcements.length).toBeGreaterThan(0);
            for (const value of [pin.networkId, pin.adminKey, peers[0].key, peers[1].key, peers[0].secret, digest]) {
                expect(announcements.join('')).not.toContain(value);
            }
        } finally {
            stun?.close();
            await Promise.all(contexts.map(context => context.close()));
            await phone?.close();
        }
    });
