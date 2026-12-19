import { expect, test } from '@playwright/test';
import type { networkAdmission } from '../../extensions/keewebx-mesh/tests/revision-admission-fixture';
import { revisionFixture } from './revision-fixture';

declare global {
    interface Window { networkAdmission: typeof networkAdmission }
}

const load = revisionFixture('admission');
test.beforeEach(async ({ page }) => load(page));

test('opening a profile never adopts a legacy pairing or a loose roster and never starts discovery', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { localProfile, profileKey } = window.networkAdmission;
        const { openNetwork, networkStorage, nonce, allow, failure } = window.revisionTest;
        const { session, identity, cache, events, activity } = await localProfile();
        const pin = { networkId: nonce(), adminKey: identity.publicKey };
        await cache.edit(store => store.add([{ key: nonce(), secret: nonce() }], ['device-sync-devices', 1]));
        const store = networkStorage(cache.db, pin.networkId);
        (await openNetwork(pin, identity, store, allow, 'create')).close();
        const host = session();
        const empty = !await host.open() && !(await cache.keys(IDBKeyRange.only(profileKey()))).length;
        const before = activity.opened;
        const first = host.pair(undefined, events);
        const busy = await failure(host.open());
        const invitation = await first;
        const duplicate = await failure(host.pair(undefined, events));
        invitation.stop();
        const second = await host.pair(undefined, events);
        invitation.stop();
        const stillBusy = await failure(host.open());
        second.stop();
        const enrolled = await failure(host.pair('another network', events));
        host.close();
        const after = session();
        const saved = await after.open();
        const own = saved?.roster.list.networkId !== pin.networkId && saved?.roster.list.members.length === 1;
        after.close();
        cache.db.close();
        return { empty, before, own, activity, busy, duplicate, stillBusy, enrolled };
    });
    expect(result).toEqual({
        empty: true, before: 0, own: true, activity: { opened: 4, closed: 4 },
        busy: 'network operation in progress', duplicate: 'network operation in progress',
        stillBusy: 'network operation in progress', enrolled: 'already enrolled'
    });
});

test('two first enrollments racing on different network IDs commit exactly one profile and roster', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { localProfile, bindProfile } = window.networkAdmission;
        const { open, openNetwork, networkStorage, nonce, allow } = window.revisionTest;
        const { cache, identity, session } = await localProfile();
        const other = await open();
        const stores = [cache, other].map(({ db }) => {
            const pin = { networkId: nonce(), adminKey: identity.publicKey };
            const store = networkStorage(db, pin.networkId, undefined, bindProfile(identity, undefined, pin));
            return { pin, store };
        });
        const results = await Promise.allSettled(stores.map(({ pin, store }) =>
            openNetwork(pin, identity, store, allow, 'create')));
        const host = session();
        const saved = await host.open();
        const rows = await Promise.all(stores.map(({ store }) => cache.keys(IDBKeyRange.only(store.anchor()))));
        const winner = results.findIndex(result => result.status === 'fulfilled');
        const same = stores[winner]?.pin.networkId === saved?.roster.list.networkId;
        for (const result of results) if (result.status === 'fulfilled') result.value.close();
        host.close();
        cache.db.close();
        other.db.close();
        return { same, committed: results.filter(r => r.status === 'fulfilled').length, rows: rows.flat().length };
    });
    expect(result).toEqual({ same: true, committed: 1, rows: 1 });
});

test('a different tab advancing the catalog invalidates stale readers, writers and transfers', async ({ page, context }) => {
    const other = await context.newPage();
    await load(other);
    const stale = await page.evaluateHandle(async () => {
        const { localProfile } = window.networkAdmission;
        const { nonce } = window.revisionTest;
        const { cache, session, create } = await localProfile();
        await create();
        const [owner, reader, writer] = [session(), session(), session()];
        const live = (await owner.open())!;
        const share = await live.publish(nonce(), nonce());
        owner.close();
        const read = (await reader.open())!;
        const write = (await writer.open())!;
        const leases = [read.transfer(share), write.transfer(share)];
        return { read, write, leases, reader, writer, cache };
    });
    await other.evaluate(async () => {
        const { cache, session } = await window.networkAdmission.localProfile(true);
        const owner = session();
        const active = (await owner.open())!;
        await active.stop(active.shares[0]);
        owner.close();
        cache.db.close();
    });
    await other.close();
    const result = await stale.evaluate(async ({ read, write, leases, reader, writer, cache }) => {
        const { nonce, failure } = window.revisionTest;
        const errors = await Promise.all([
            failure(read.checkRoster(read.roster.digest)), failure(write.publish(nonce(), nonce()))
        ]);
        const revoked = leases.every(lease => lease.signal.aborted);
        const current = await writer.open();
        const count = current?.shares.length;
        const generation = current?.generation;
        reader.close();
        writer.close();
        cache.db.close();
        return { errors, revoked, count, generation };
    });
    await stale.dispose();
    expect(result).toEqual({
        errors: ['network profile changed', 'network profile changed'], revoked: true, count: 0, generation: 3
    });
});

test('a lock just before commit rolls back the signed profile together with the network', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { localProfile, bindProfile, readProfile } = window.networkAdmission;
        const { networkStorage, failure, allow } = window.revisionTest;
        const { cache, identity, session, create } = await localProfile();
        await create();
        const saved = (await readProfile(cache.db, identity, allow))!;
        const store = networkStorage(cache.db, saved.networkId, undefined, bindProfile(identity, saved, saved));
        const row = (await store.read())!;
        let calls = 0;
        const locked = await failure(store.save(row.generation, row.state, () => {
            if (++calls === 3) throw Error('locked');
        }));
        const after = (await readProfile(cache.db, identity, allow))!;
        const host = session();
        const generation = (await host.open())?.generation;
        host.close();
        cache.db.close();
        return { locked, same: saved.signature === after.signature, generation };
    });
    expect(result).toEqual({ locked: 'locked', same: true, generation: 1 });
});

test('a partial rollback, lost pin or mismatched signing key cannot reopen a stored network', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { localProfile, profileKey, deviceKey, generateIdentity, readProfile } = window.networkAdmission;
        const { networkStorage, failure, nonce, allow } = window.revisionTest;
        const { cache, identity, session, create } = await localProfile();
        await create();
        const host = session();
        const network = (await host.open())!;
        const old = (await readProfile(cache.db, identity, allow))!;
        const store = networkStorage(cache.db, old.networkId);
        const key = store.anchor();
        const [first] = await cache.values(IDBKeyRange.only(key));
        const share = await network.publish(nonce(), nonce());
        const lease = network.transfer(share);
        const latest = (await readProfile(cache.db, identity, allow))!;
        const [last] = await cache.values(IDBKeyRange.only(key)) as [{ state: { shares: unknown[] } }];
        const unbound = await failure(store.read());
        await cache.edit(store => store.put(old, profileKey()));
        const oldPin = await failure(host.open());
        const canceled = lease.signal.aborted;
        await cache.edit(store => {
            store.put(latest, profileKey());
            store.put(first, key);
        });
        const oldRow = await failure(host.open());
        await cache.edit(store => store.put({ ...last, state: { ...last.state, shares: [] } }, key));
        const tampered = await failure(host.open());
        await cache.edit(store => {
            store.put(last, key);
            store.put({ ...latest, digest: nonce() }, profileKey());
        });
        const forged = await failure(host.open());
        await cache.edit(store => store.delete(profileKey()));
        const orphan = await host.open();
        const [keys] = await cache.values(IDBKeyRange.only(deviceKey())) as CryptoKeyPair[];
        const other = await generateIdentity();
        await cache.edit(store => {
            store.put(latest, profileKey());
            store.put({ publicKey: keys.publicKey, privateKey: other.privateKey }, deviceKey());
        });
        const wrongSecret = await failure(host.open());
        await cache.edit(store => store.put(other, deviceKey()));
        const wrongDevice = await failure(host.open());
        host.close();
        cache.db.close();
        return { oldPin, oldRow, canceled, unbound, forged, tampered, orphan: !orphan, wrongSecret, wrongDevice };
    });
    expect(result).toEqual({
        oldPin: 'untrusted network record', oldRow: 'untrusted network record', canceled: true,
        unbound: 'network profile required', forged: 'signature', tampered: 'network state changed',
        orphan: true, wrongSecret: 'signature', wrongDevice: 'device identity changed'
    });
});
