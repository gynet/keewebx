import { expect, test } from '@playwright/test';
import { loadStorage } from './revision-fixture';

test.beforeEach(async ({ page }) => loadStorage(page));

test('offline removals persist, survive retries and cannot undo a subsequent explicit grant', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, vault, file, signer, vaultMembership, browserMembership, allow, failure } = window.revisionTest;
        const cache = await open();
        await cache.save();
        await cache.save('replica');
        const me = await signer(), member = await signer();
        const owner = me.publicKey, peer = member.publicKey;
        const issuer = vaultMembership(vault, owner, null);
        const local = browserMembership(cache.db, file, vault, owner, allow);
        const replica = browserMembership(cache.db, 'replica', vault, owner, allow);
        const grant = { ...await issuer.prove(member), capabilities: ['storage-only'] as const };
        const initial = await issuer.issue(me, [grant]);
        const first = await local.commit(null, initial.list);
        const join = replica.join(peer);
        await join.accept(await local.approve(me, peer, join.request, first));
        const late = replica.join(peer);
        const delayed = await local.approve(me, peer, late.request, first);
        const removed = await local.revoke(me, peer, first);
        const notice = (await local.revocations.pending(peer))!;
        const stale = replica.policy(first.digest);
        const denied = await failure(replica.revocations.apply(owner, notice));
        await stale.current();
        await replica.revocations.apply(peer, notice);
        const oldTab = await failure(stale.current());
        const rollback = await failure(late.accept(delayed));
        const genesis = await failure(replica.commit(null, initial.list));
        const saveAgain = await replica.revocations.apply(peer, notice);
        const fresh = vaultMembership(vault, owner, removed);
        const reissued = await fresh.issue(me, [grant]);
        const next = await local.commit(removed, reissued.list);
        const alreadyCanceled = !await local.revocations.pending(peer);
        const again = replica.join(peer);
        await again.accept(await local.approve(me, peer, again.request, next));
        const tooLate = await failure(replica.revocations.apply(peer, notice));
        const recovered = (await replica.load())?.checkpoint.epoch;
        await local.revoke(me, peer, next);
        const oldAck = await local.revocations.acknowledge(notice);
        const newest = await local.revocations.pending(peer);
        // A device may completely miss an intervening short-lived grant.
        // Its local record must still advance and reject the older notice.
        await replica.revocations.apply(peer, newest!);
        const active = (await local.load())!.checkpoint;
        const temporary = await vaultMembership(vault, owner, active).issue(me, [grant]);
        const transient = await local.commit(active, temporary.list);
        await local.revoke(me, peer, transient);
        const last = (await local.revocations.pending(peer))!;
        const advanced = await replica.revocations.apply(peer, last);
        const obsolete = await failure(replica.revocations.apply(peer, newest!));
        return {
            denied, oldTab, rollback, genesis, retry: saveAgain.epoch, alreadyCanceled, tooLate,
            recovered, oldAck, pending: newest?.epoch, advanced: advanced.epoch, obsolete
        };
    });
    expect(result).toEqual({
        denied: 'revocation target', oldTab: 'stale membership', rollback: 'membership revoked',
        genesis: 'membership revoked', retry: 2, alreadyCanceled: true, tooLate: 'stale revocation',
        recovered: 3, oldAck: false, pending: 4, advanced: 6, obsolete: 'stale revocation'
    });
});

test('a repeated enrollment cannot acknowledge a corrupt list under an intact checkpoint', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, vault, file, signer, vaultMembership, browserMembership, allow, failure, fileRecords } =
            window.revisionTest;
        const cache = await open();
        await cache.save();
        await cache.save('replica');
        const me = await signer(), peer = await signer();
        const owner = me.publicKey, device = peer.publicKey;
        const issuer = vaultMembership(vault, owner, null);
        const registry = browserMembership(cache.db, file, vault, owner, allow);
        const replica = browserMembership(cache.db, 'replica', vault, owner, allow);
        const { list } = await issuer.issue(me, [{ ...await issuer.prove(peer), capabilities: ['read'] }]);
        const checkpoint = await registry.commit(null, list);
        const key = fileRecords('replica', 'membership').key('head');
        await cache.edit(store => store.put({ checkpoint, list: { ...list, version: 2 } }, key));
        const join = replica.join(device);
        const reply = await registry.approve(me, device, join.request, checkpoint);
        return failure(join.accept(reply));
    });
    expect(result).toBe('membership header');
});

test('enrollment respects revocation in another tab and never replaces a newer local list', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, vault, file, signer, vaultMembership, browserMembership, allow, failure } = window.revisionTest;
        const a = await open(), b = await open();
        await a.save();
        await b.save('replica');
        const me = await signer(), peer = await signer();
        const owner = me.publicKey, device = peer.publicKey;
        const issuer = vaultMembership(vault, owner, null);
        const registry = browserMembership(a.db, file, vault, owner, allow);
        const second = browserMembership(b.db, file, vault, owner, allow);
        const replica = browserMembership(b.db, 'replica', vault, owner, allow);
        const initial = await issuer.issue(me, [{ ...await issuer.prove(peer), capabilities: ['read'] }]);
        const first = await registry.commit(null, initial.list);
        const joining = replica.join(device);
        const late = replica.join(device);
        const reply = await registry.approve(me, device, joining.request, first);
        const delayed = await registry.approve(me, device, late.request, first);
        const installed = await joining.accept(reply);
        const replay = await failure(joining.accept(reply));
        const removed = await issuer.issue(me, []);
        const interrupted = await failure(registry.approve({
            publicKey: owner,
            async sign(data) {
                const signature = await me.sign(data);
                await second.commit(first, removed.list);
                return signature;
            }
        }, device, late.request, first));
        const denied = await failure(registry.approve(me, device, late.request, removed.checkpoint));
        await replica.commit(installed, removed.list);
        const rollback = await failure(late.accept(delayed));
        return { replay, interrupted, denied, rollback, members: (await replica.load())!.list.members.length };
    });
    expect(result).toEqual({
        replay: 'enrollment reply', interrupted: 'stale membership', denied: 'unknown member',
        rollback: 'stale membership', members: 0
    });
});

test('rotating a signed list isolates destinations, invalidates old tabs and never grants uploads by itself', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, vault, file, signer, vaultMembership, browserMembership, allow, failure, signRevision, fileRecords } =
            window.revisionTest;
        const a = await open(), b = await open();
        await a.save();
        const me = await signer(), node = await signer(), other = await signer();
        const owner = me.publicKey;
        const issuer = vaultMembership(vault, owner, null);
        const registry = browserMembership(a.db, file, vault, owner, allow);
        const second = browserMembership(b.db, file, vault, owner, allow);
        const author = { ...await issuer.prove(me), capabilities: ['submit'] as const };
        const one = { ...await issuer.prove(node), capabilities: ['storage-only'] as const };
        const two = { ...await issuer.prove(other), capabilities: ['storage-only'] as const };
        const initial = await issuer.issue(me, [author, one, two]);
        const first = await registry.commit(null, initial.list);
        const previous = (await second.load())!;
        const oldGuard = previous.guard(node.publicKey);
        oldGuard('storage-only');
        const notSelected = !await registry.selected(owner, node.publicKey);
        const notOwner = await failure(registry.select(other.publicKey, node.publicKey, first));
        const firstTarget = await registry.select(owner, node.publicKey, first);
        const sibling = await registry.select(owner, other.publicKey, first);
        const repeated = await second.select(owner, node.publicKey, first);
        const queue = a.stores(file, vault, allow, first.digest).queue;
        const bytes = new Uint8Array([1]).buffer;
        const revision = await signRevision(me, { vaultId: vault, parents: [], timestamp: 1 }, bytes);
        const snapshot = { revision, bytes };
        await queue.stage(firstTarget, owner, snapshot, allow);
        await queue.stage(sibling, owner, snapshot, allow);
        const removed = await issuer.issue(me, [author, two]);
        const next = await second.commit(first, removed.list);
        const stale = await failure(Promise.resolve().then(() => oldGuard('storage-only')));
        const oldTab = await failure(queue.list(vault, other.publicKey));
        const replay = await failure(registry.commit(null, initial.list));
        const staleSelect = await failure(registry.select(owner, other.publicKey, first));
        const denied = await failure(registry.select(owner, node.publicKey, next));
        const kept = (await registry.selected(owner, other.publicKey))!;
        const resumed = a.stores(file, vault, allow, next.digest).queue;
        const remaining = await resumed.list(vault, other.publicKey);
        const deleted = await a.keys(fileRecords(file, 'revisions', vault, 'queue').range(node.publicKey));
        const restored = await issuer.issue(me, [author, one, two]);
        const latest = await second.commit(next, restored.list);
        const mustSelectAgain = !await registry.selected(owner, node.publicKey);
        const regrant = await registry.select(owner, node.publicKey, latest);
        const outdated = await registry.deselect(firstTarget);
        const empty = await a.stores(file, vault, allow, latest.digest).queue.list(vault, node.publicKey);
        const deselected = await second.deselect(regrant);
        return {
            notSelected, notOwner, stable: firstTarget.grantId === repeated.grantId,
            stale, oldTab, replay, staleSelect, denied, kept: kept.grantId === sibling.grantId,
            pending: remaining.length, deleted, mustSelectAgain, fresh: regrant.grantId !== firstTarget.grantId,
            outdated, empty, deselected, disabled: !await registry.selected(owner, node.publicKey)
        };
    });
    expect(result).toEqual({
        notSelected: true, notOwner: 'access denied', stable: true, stale: 'stale membership',
        oldTab: 'stale membership', replay: 'stale membership', staleSelect: 'stale membership',
        denied: 'access denied', kept: true, pending: 1, deleted: [], mustSelectAgain: true,
        fresh: true, outdated: false, empty: [], deselected: true, disabled: true
    });
});

test('competing signed histories cannot silently replace a local file or roll back its checkpoint', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, vault, file, signer, vaultMembership, browserMembership, allow, failure, nonce, fileRecords } =
            window.revisionTest;
        const a = await open(), b = await open();
        await a.save();
        const me = await signer(), other = await signer(), owner = me.publicKey;
        const init = vaultMembership(vault, owner, null);
        const original = await init.issue(me, []);
        const registry = browserMembership(a.db, file, vault, owner, allow);
        const first = await registry.commit(null, original.list);
        const fork = vaultMembership(vault, owner, first);
        const left = await init.issue(me, [{ ...await init.prove(me), capabilities: ['read'] }]);
        const right = await fork.issue(me, [{ ...await fork.prove(other), capabilities: ['forward'] }]);
        const second = browserMembership(b.db, file, vault, owner, allow);
        const results = await Promise.allSettled([registry.commit(first, left.list), second.commit(first, right.list)]);
        const winner = results[0].status === 'fulfilled' ? left : right;
        const repeated = await registry.commit(first, winner.list);
        const wrongOwner = await failure(browserMembership(a.db, file, vault, other.publicKey, allow).load());
        const wrongVault = await failure(browserMembership(a.db, file, nonce(), owner, allow).load());
        a.db.close();
        b.db.close();
        const reopened = await open();
        const current = browserMembership(reopened.db, file, vault, owner, allow);
        const restored = (await current.load())!;
        const key = fileRecords(file, 'membership').key('head');
        await reopened.edit(store => store.put({ checkpoint: winner.checkpoint, list: original.list }, key));
        const tampered = await failure(current.load());
        await reopened.remove(file);
        const afterRemoval = await reopened.keys(fileRecords(file).range());
        const missing = await failure(current.commit(null, original.list));
        return {
            outcomes: results.map(r => r.status).sort(), stable: repeated.digest === winner.checkpoint.digest,
            restored: restored.checkpoint.digest === winner.checkpoint.digest, wrongOwner, wrongVault,
            tampered, afterRemoval, missing
        };
    });
    expect(result).toEqual({
        outcomes: ['fulfilled', 'rejected'], stable: true, restored: true,
        wrongOwner: 'membership checkpoint', wrongVault: 'membership checkpoint', tampered: 'membership chain',
        afterRemoval: [], missing: 'file no longer stored'
    });
});

test('revocation between durable storage and readback prevents a receipt and stops new writes', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, vault, file, signer, vaultMembership, browserMembership, allow, failure, signRevision, nonce,
            browserSnapshots, revisionNode } = window.revisionTest;
        const a = await open(), b = await open();
        await a.save();
        const me = await signer(), node = await signer(), owner = me.publicKey;
        const issuer = vaultMembership(vault, owner, null);
        const original = await issuer.issue(me, [
            { ...await issuer.prove(me), capabilities: ['submit'] },
            { ...await issuer.prove(node), capabilities: ['storage-only'] }
        ]);
        const registry = browserMembership(a.db, file, vault, owner, allow);
        const second = browserMembership(b.db, file, vault, owner, allow);
        const checkpoint = await registry.commit(null, original.list);
        const session = (await registry.load())!;
        const saved = browserSnapshots(a.db, file, vault, allow, registry.admission(session));
        const revoked = await issuer.issue(me, []);
        const destination = revisionNode({
            ...saved,
            async putIfAbsent(snapshot, guard) {
                await saved.putIfAbsent(snapshot, guard);
                await second.commit(checkpoint, revoked.list);
            }
        }, node, vault, () => checkpoint.digest);
        async function sign(n: number) {
            const bytes = new Uint8Array([n]).buffer;
            return { revision: await signRevision(me, { vaultId: vault, parents: [], timestamp: n }, bytes), bytes };
        }
        const initial = await sign(1);
        const receipt = await failure(destination.put(owner, nonce(), initial));
        const write = await failure(saved.putIfAbsent(await sign(2), allow));
        const list = await failure(saved.list(vault));
        const kept = await a.stores().snapshots.list(vault);
        return { receipt, write, list, kept: kept.length, original: kept[0]?.revisionId === initial.revision.revisionId };
    });
    expect(result).toEqual({
        receipt: 'stale membership', write: 'stale membership', list: 'stale membership', kept: 1, original: true
    });
});

test('a failed rotation rolls back both the checkpoint and the destination queue', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, vault, file, signer, vaultMembership, browserMembership, allow, failure, nonce } = window.revisionTest;
        const cache = await open();
        await cache.save();
        const me = await signer(), node = await signer(), owner = me.publicKey;
        const issuer = vaultMembership(vault, owner, null);
        const original = await issuer.issue(me, [
            { ...await issuer.prove(me), capabilities: ['submit'] },
            { ...await issuer.prove(node), capabilities: ['storage-only'] }
        ]);
        const registry = browserMembership(cache.db, file, vault, owner, allow);
        const checkpoint = await registry.commit(null, original.list);
        const grant = await registry.select(owner, node.publicKey, checkpoint);
        const queue = cache.stores(file, vault, allow, checkpoint.digest).queue;
        const row = { vaultId: vault, peer: node.publicKey, grantId: grant.grantId, revisionId: nonce(), entryId: nonce() };
        await queue.insert(row, allow);
        const removed = await issuer.issue(me, []);
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...args) {
            const request = put.apply(this, args);
            const tx = this.transaction;
            if (tx.db === cache.db && Array.isArray(args[1]) && args[1].includes('membership')) {
                request.addEventListener('success', () => tx.abort());
            }
            return request;
        };
        let aborted: string, noticeAborted: string;
        try {
            aborted = await failure(registry.commit(checkpoint, removed.list));
            noticeAborted = await failure(registry.revoke(me, node.publicKey, checkpoint));
        } finally {
            IDBObjectStore.prototype.put = put;
        }
        const unchanged = (await registry.load())?.checkpoint.digest === checkpoint.digest;
        const stillSelected = (await registry.selected(owner, node.publicKey))?.grantId === row.grantId;
        const pending = await queue.has(row);
        const orphaned = !!await registry.revocations.pending(node.publicKey);
        await registry.commit(checkpoint, removed.list);
        return { aborted, noticeAborted, unchanged, stillSelected, pending, orphaned, after: await queue.has(row) };
    });
    expect(result).toEqual({
        aborted: 'AbortError', noticeAborted: 'AbortError', unchanged: true, stillSelected: true,
        pending: true, orphaned: false, after: false
    });
});

test('five identities keep separate roles for two local copies, even with identical file contents', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, vault, file, signer, vaultMembership, browserMembership, allow, failure, nonce, fileRecords } =
            window.revisionTest;
        const cache = await open();
        const otherVault = nonce(), otherFile = file + '-2';
        await Promise.all([cache.save(file), cache.save(otherFile)]);
        const [me, phone, laptop, node, tablet] = await Promise.all(Array.from({ length: 5 }, signer));
        const owner = me.publicKey;
        const left = vaultMembership(vault, owner, null);
        const right = vaultMembership(otherVault, owner, null);
        const team = await left.issue(me, [
            { ...await left.prove(me), capabilities: ['read', 'submit'] },
            { ...await left.prove(phone), capabilities: ['read'] },
            { ...await left.prove(laptop), capabilities: ['forward'] },
            { ...await left.prove(node), capabilities: ['storage-only'] },
            { ...await left.prove(tablet), capabilities: ['submit'] }
        ]);
        const pair = await right.issue(me, [
            { ...await right.prove(me), capabilities: ['submit'] },
            { ...await right.prove(phone), capabilities: ['storage-only'] }
        ]);
        const a = browserMembership(cache.db, file, vault, owner, allow);
        const b = browserMembership(cache.db, otherFile, otherVault, owner, allow);
        const first = await a.commit(null, team.list);
        const second = await b.commit(null, pair.list);
        const leftGrant = await a.select(owner, node.publicKey, first);
        const rightGrant = await b.select(owner, phone.publicKey, second);
        const wrongRole = await failure(a.select(owner, phone.publicKey, first));
        const wrongDevice = await failure(b.select(owner, node.publicKey, second));
        const wrongVault = await failure(b.deselect(leftGrant));
        const wrongList = await failure(a.commit(first, pair.list));
        const profiles = [(await a.load())!.list.members.length, (await b.load())!.list.members.length];
        const independent = leftGrant.grantId !== rightGrant.grantId;
        await cache.remove(file);
        const removed = await cache.keys(fileRecords(file).range());
        const unchanged = (await b.selected(owner, phone.publicKey))?.grantId === rightGrant.grantId;
        return { profiles, independent, wrongRole, wrongDevice, wrongVault, wrongList, removed, unchanged };
    });
    expect(result).toEqual({
        profiles: [5, 2], independent: true, wrongRole: 'access denied', wrongDevice: 'access denied',
        wrongVault: 'wrong destination', wrongList: 'membership header', removed: [], unchanged: true
    });
});

test('concurrent introductions agree on one secret and disappear on rotation or withdrawal', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { open, vault, file, signer, vaultMembership, browserMembership, browserIntroductions,
            allow, failure, fileRecords } = window.revisionTest;
        const cache = await open(), tab = await open();
        await cache.save();
        await cache.save('reader');
        const owner = await signer(), a = await signer(), b = await signer(), c = await signer();
        const issuer = vaultMembership(vault, owner.publicKey, null);
        const initial = await issuer.issue(owner, await Promise.all([a, b, c].map(async reader =>
            ({ ...await issuer.prove(reader), capabilities: ['read'] as const }))));
        const registry = browserMembership(cache.db, file, vault, owner.publicKey, allow);
        const checkpoint = await registry.commit(null, initial.list);
        const replica = browserMembership(cache.db, 'reader', vault, owner.publicKey, allow);
        const join = replica.join(a.publicKey);
        await join.accept(await registry.approve(owner, a.publicKey, join.request, checkpoint));
        const roster = (await registry.load())!;
        const second = browserMembership(tab.db, file, vault, owner.publicKey, allow);
        const firstTab = browserIntroductions(cache.db, file, roster, allow);
        const secondTab = browserIntroductions(tab.db, file, (await second.load())!, allow);
        const local = browserIntroductions(cache.db, 'reader', (await replica.load())!, allow);
        const [left, right] = await Promise.all([
            firstTab.issue(owner, a.publicKey, b.publicKey), secondTab.issue(owner, b.publicKey, a.publicKey)
        ]);
        await local.install(a.publicKey, b.publicKey, left);
        await local.install(a.publicKey, b.publicKey, right);
        const neighbors = await local.neighbors(a.publicKey);
        const third = await failure(local.lookup(a.publicKey, c.publicKey));
        const substituted = await failure(local.install(a.publicKey, c.publicKey, left));
        const count = async (id: string) => (await cache.keys(fileRecords(id, 'membership', 'introduction').range())).length;
        const duringSigning = await failure(firstTab.issue({
            publicKey: owner.publicKey,
            async sign(bytes) {
                const signature = await owner.sign(bytes);
                await second.revoke(owner, a.publicKey, checkpoint);
                return signature;
            }
        }, b.publicKey, c.publicKey));
        const ownerCount = await count(file);
        const stale = await failure(firstTab.lookup(a.publicKey, b.publicKey));
        const retainedUntilNotified = await count('reader');
        await replica.revocations.apply(a.publicKey, (await registry.revocations.pending(a.publicKey))!);
        const after = await failure(local.neighbors(a.publicKey));
        return {
            same: left.secret === right.secret && left.signature === right.signature,
            onlyB: neighbors.length === 1 && neighbors[0] === b.publicKey, third, substituted, duringSigning,
            ownerCount, stale, retainedUntilNotified, after, replicaCount: await count('reader')
        };
    });
    expect(result).toEqual({
        same: true, onlyB: true, third: 'missing introduction', substituted: 'introduction fields',
        duringSigning: 'stale membership', ownerCount: 0, stale: 'stale membership',
        retainedUntilNotified: 1, after: 'stale membership', replicaCount: 0
    });
});

test('a fresh owner challenge can bridge missed epochs without retaining old contacts or accepting a fork',
    async ({ page }) => {
        const result = await page.evaluate(async () => {
            const { open, vault, file, signer, vaultMembership, browserMembership, browserIntroductions, allow, failure } =
                window.revisionTest;
            const cache = await open();
            await cache.save();
            await cache.save('reader');
            const owner = await signer(), a = await signer(), b = await signer();
            const issuer = vaultMembership(vault, owner.publicKey, null);
            const readers = await Promise.all([a, b].map(async reader =>
                ({ ...await issuer.prove(reader), capabilities: ['read'] as const })));
            const registry = browserMembership(cache.db, file, vault, owner.publicKey, allow);
            const replica = browserMembership(cache.db, 'reader', vault, owner.publicKey, allow);
            const first = await registry.commit(null, (await issuer.issue(owner, readers)).list);
            const join = replica.join(a.publicKey);
            await join.accept(await registry.approve(owner, a.publicKey, join.request, first));
            const old = browserIntroductions(cache.db, 'reader', (await replica.load())!, allow);
            const source = browserIntroductions(cache.db, file, (await registry.load())!, allow);
            const ticket = await source.issue(owner, a.publicKey, b.publicKey);
            await old.install(a.publicKey, b.publicKey, ticket);
            const late = replica.join(a.publicKey, first);
            const second = await registry.commit(first, (await issuer.issue(owner, [readers[0]])).list);
            const delayed = await registry.approve(owner, a.publicKey, late.request, second);
            const third = await registry.commit(second, (await issuer.issue(owner, readers)).list);
            const refresh = replica.join(a.publicKey, first);
            const skipped = await failure(replica.commit(first, (await registry.load())!.list));
            const installed = await refresh.accept(await registry.approve(owner, a.publicKey, refresh.request, third));
            const stale = await failure(late.accept(delayed));
            const contacts = browserIntroductions(cache.db, 'reader', (await replica.load())!, allow);
            const rejected = await failure(contacts.install(a.publicKey, b.publicKey, ticket));
            const fork = vaultMembership(vault, owner.publicKey, second);
            const alternate = await fork.issue(owner, [readers[0]]);
            const attempt = replica.join(a.publicKey, third);
            const alternateReply = await window.revisionTest.approveEnrollment(
                owner, alternate, a.publicKey, attempt.request, allow);
            const conflict = await failure(attempt.accept(alternateReply));
            return { skipped, epoch: installed.epoch, stale, rejected,
                peers: await contacts.neighbors(a.publicKey), conflict };
        });
        expect(result).toEqual({
            skipped: 'membership chain', epoch: 3, stale: 'stale membership', rejected: 'introduction fields',
            peers: [], conflict: 'stale membership'
        });
    });
