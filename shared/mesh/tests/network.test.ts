import { expect, test } from 'bun:test';
import { generateIdentity, identity, nonce, type Identity } from '@keewebx/crypto';
import { maxRosterChanges, openNetwork, proveNetworkMember, type NetworkRoster, type NetworkStore, type ShareEvent } from '../src';
import { issueRoster } from '../src/network-roster';

const signer = async () => identity(await generateIdentity());
const allow = () => {};
function memory() {
    let saved: Awaited<ReturnType<NetworkStore['read']>>;
    const store: NetworkStore = {
        async read() { return structuredClone(saved); },
        async save(generation, state, guard, superseded = []) {
            guard();
            if ((saved?.generation ?? 0) !== generation) return false;
            const previous = [...(saved?.previous ?? []), ...superseded].slice(-maxRosterChanges);
            saved = structuredClone({ generation: generation + 1, state, previous });
            return true;
        }
    };
    return store;
}

async function group() {
    const [a, b, c, d, storage] = await Promise.all(Array.from({ length: 5 }, signer));
    const pin = { networkId: nonce(), adminKey: a.publicKey };
    const admin = await openNetwork(pin, a, memory(), allow, 'create');
    const initial = admin.roster;
    const enrolled = await admin.changeMembers([...initial.list.members, ...await Promise.all([
        proveNetworkMember(pin, b, 2), proveNetworkMember(pin, c, 2), proveNetworkMember(pin, storage, 2, 'storage-only')
    ])]);
    function invite(local: Identity, store = memory()) {
        return openNetwork(pin, local, store, allow, { roster: admin.roster.list, digest: admin.roster.digest });
    }
    const owner = await invite(b);
    const db = memory();
    const receiver = await invite(c, db);
    const resume = () => openNetwork(pin, c, db, allow);
    const send = (event: ShareEvent) => receiver.receive(b.publicKey, enrolled.digest, event);
    const publish = () => owner.publish(nonce(), nonce());
    return { pin, a, b, c, d, storage, admin, enrolled, initial, owner, receiver, db, invite, resume, send, publish };
}

test('an empty network admits devices independently of any vault and pins the enrollment digest', async () => {
    const { admin, receiver, enrolled, invite, pin, c, d, b } = await group();
    expect(receiver.roster.list).toEqual(admin.roster.list);
    expect(receiver.shares).toEqual([]);
    expect(receiver.roster.list.members).toHaveLength(4);
    await expect(invite(d)).rejects.toThrow('admission');
    await expect(openNetwork(pin, c, memory(), allow, { roster: enrolled.list, digest: nonce() }))
        .rejects.toThrow('admission');
    await expect(receiver.changeMembers(enrolled.list.members)).rejects.toThrow('administrator');
    await expect(receiver.catalogFor(d.publicKey, enrolled.digest)).rejects.toThrow('peer');
    await expect(receiver.catalogFor(b.publicKey, nonce())).rejects.toThrow('peer');
    await expect(receiver.catalogFor(c.publicKey, enrolled.digest)).rejects.toThrow('peer');
});

test('network proofs bind roles, identities, admin and network independently of legacy grants', async () => {
    const { admin, pin, enrolled, storage, invite, d, b } = await group();
    const add = (proof: typeof enrolled.list.members[number]) =>
        admin.changeMembers([...enrolled.list.members, proof]);
    const proof = await proveNetworkMember(pin, d, 3);
    for (const invalid of [
        { ...proof, role: 'storage-only' as const },
        { ...proof, proof: nonce() + nonce() },
        await proveNetworkMember({ ...pin, networkId: nonce() }, d, 3),
        await proveNetworkMember({ ...pin, adminKey: b.publicKey }, d, 3),
        await proveNetworkMember(pin, d, 2),
        await proveNetworkMember(pin, d, 4),
        enrolled.list.members[0]
    ]) await expect(add(invalid)).rejects.toThrow();
    expect(admin.roster.digest).toBe(enrolled.digest);
    await expect((await invite(storage)).publish(nonce(), nonce())).rejects.toThrow('owner');
});

test('a later member can receive the original signed publication from a peer after the publisher leaves the session', async () => {
    const { owner, publish, send, receiver, admin, enrolled, d, b, c, pin, invite } = await group();
    const shared = await publish();
    await send(shared);
    owner.close();
    const next = await admin.changeMembers([...enrolled.list.members, await proveNetworkMember(pin, d, 3)]);
    await receiver.acceptRoster(next.list);
    const later = await invite(d);
    const offered = await receiver.catalogFor(d.publicKey, next.digest);
    await later.receive(c.publicKey, next.digest, structuredClone(offered.events[0]));
    expect(later.shares).toEqual([shared]);
    expect(later.shares[0].originalOwner).toBe(b.publicKey);
    expect((await later.catalogFor(c.publicKey, next.digest)).digest).toBe(offered.digest);
    await expect(later.publish(shared.vaultId, nonce())).rejects.toThrow('already shared');
    await expect(later.stop(shared)).rejects.toThrow('owner');
});

test('a signed stop is final in either order, including after restore and when forwarded by another member', async () => {
    const { publish, send, owner, receiver, resume, admin, enrolled, a, c } = await group();
    const shared = await publish();
    await admin.receive(c.publicKey, enrolled.digest, shared);
    await expect(admin.stop(shared)).rejects.toThrow('owner');
    const stopped = await owner.stop(shared);
    await admin.receive(c.publicKey, enrolled.digest, stopped);
    const offered = await admin.catalogFor(c.publicKey, enrolled.digest);
    await receiver.receive(a.publicKey, enrolled.digest, offered.events[0]);
    const generation = receiver.generation;
    await send(shared);
    await send(stopped);
    expect(receiver.generation).toBe(generation);
    const restored = await resume();
    await restored.receive(a.publicKey, enrolled.digest, shared);
    expect(restored.shares).toEqual([]);
    expect(() => restored.transfer(shared)).toThrow('inactive');
    const again = await owner.publish(shared.vaultId, shared.initialRevisionId);
    expect(again.shareId).not.toBe(shared.shareId);
    await restored.receive(a.publicKey, enrolled.digest, again);
    expect(restored.shares).toEqual([again]);
});

test('local removal survives restart without altering network records or reviving an in-flight transfer', async () => {
    const { receiver, resume, send, publish, b, enrolled } = await group();
    const one = await publish(), two = await publish();
    await send(one);
    await send(two);
    const first = receiver.transfer(one), other = receiver.transfer(two);
    const before = await receiver.catalogFor(b.publicKey, enrolled.digest);
    await receiver.setRemoved(one, true);
    expect(first.signal.aborted).toBe(true);
    expect(other.signal.aborted).toBe(false);
    await send(one);
    const restored = await resume();
    expect(restored.shares).toEqual([two]);
    expect(await restored.catalogFor(b.publicKey, enrolled.digest)).toEqual(before);
    expect(() => restored.transfer(one)).toThrow('removed');
    await restored.setRemoved(one, false);
    expect(restored.transfer(one).signal.aborted).toBe(false);
    expect(() => first.guard()).toThrow();
});

test('revocation cancels work, refuses missing epochs and requires a new admission after removal', async () => {
    const { admin, b, owner, receiver, pin, enrolled, initial, send, publish, resume } = await group();
    const share = await publish();
    await send(share);
    const lease = receiver.transfer(share);
    const removed = await admin.changeMembers(enrolled.list.members.filter(m => m.deviceId !== b.publicKey));
    await expect(admin.changeMembers(enrolled.list.members)).rejects.toThrow('stale');
    const back = await admin.changeMembers([...removed.list.members, await proveNetworkMember(pin, b, 4)]);
    await expect(receiver.acceptRoster(back.list)).rejects.toThrow('chain');
    await receiver.acceptRoster(removed.list);
    await owner.acceptRoster(removed.list);
    expect(lease.signal.aborted).toBe(true);
    expect(() => owner.shares).toThrow('not a network member');
    await expect(receiver.acceptRoster(initial.list)).rejects.toThrow('chain');
    await expect(send(share)).rejects.toThrow('peer');
    await receiver.acceptRoster(back.list);
    const restored = await resume();
    expect(restored.shares).toEqual([]);
    await expect(restored.receive(b.publicKey, back.digest, share)).rejects.toThrow('owner');
});

test('tampering with the origin, vault, scope, kind or original version is rejected before storage', async () => {
    const { receiver, send, publish, a, pin, c, enrolled } = await group();
    const share = await publish();
    const generation = receiver.generation;
    for (const change of [{ originalOwner: a.publicKey }, { shareId: nonce() }, { networkId: nonce() },
        { initialRevisionId: nonce() }, { vaultId: nonce() }, { joined: 1 }, { signature: nonce() + nonce() }]) {
        await expect(send({ ...share, ...change })).rejects.toThrow();
    }
    const { initialRevisionId, vaultId, ...base } = share;
    await expect(send({ ...base, kind: 'stopped' })).rejects.toThrow();
    expect(receiver.generation).toBe(generation);
    const foreign = { ...pin, networkId: nonce() };
    await expect(openNetwork(foreign, c, memory(), allow, { roster: enrolled.list, digest: enrolled.digest }))
        .rejects.toThrow('header');
});

test('a roster fork cannot overwrite the pinned digest and a stale tab cannot overwrite a stop', async () => {
    const { publish, send, owner, resume, receiver, a, pin, initial, enrolled, b } = await group();
    const fork = await issueRoster(pin, a, initial, enrolled.list.members.filter(m => m.deviceId !== b.publicKey));
    await expect(receiver.acceptRoster(fork.list)).rejects.toThrow('fork');
    const share = await publish();
    await send(share);
    const stale = await resume();
    const lease = stale.transfer(share);
    await send(await owner.stop(share));
    await expect(stale.setRemoved(share, true)).rejects.toThrow('changed');
    expect(lease.signal.aborted).toBe(true);
    expect((await resume()).shares).toEqual([]);
});

test('accepted data is detached before verification and a stop always cancels the correct live transfer', async () => {
    const { publish, send, owner, receiver } = await group();
    const shared = await publish();
    const input = { ...shared };
    const accepting = send(input);
    input.vaultId = nonce();
    input.shareId = nonce();
    await accepting;
    expect(receiver.shares).toEqual([shared]);
    const lease = receiver.transfer(shared);
    expect(receiver.transfer(shared).grantId).toBe(lease.grantId);
    const stop = { ...await owner.stop(shared) };
    const revoking = send(stop);
    stop.shareId = nonce();
    await revoking;
    expect(lease.signal.aborted).toBe(true);
    expect(() => lease.guard()).toThrow();
});

test('network controls do not serialize stale state or admit unsigned records after restart', async () => {
    const { publish, send, owner, resume, receiver, db, b, c, pin, enrolled } = await group();
    const shared = await publish();
    await send(shared);
    const saved = await db.read();
    if (!saved) throw Error('Missing fixture state');
    const invalid: NetworkStore = {
        ...db,
        async read() {
            return { ...saved, state: { ...saved.state, shares: [{ ...shared, vaultId: nonce() }] } };
        }
    };
    await expect(openNetwork(pin, c, invalid, allow)).rejects.toThrow('signature');
    const tab = await resume();
    const lease = tab.transfer(shared);
    await send(await owner.stop(shared));
    await expect(tab.catalogFor(b.publicKey, enrolled.digest)).rejects.toThrow('network changed');
    expect(lease.signal.aborted).toBe(true);
    expect(receiver.shares).toEqual([]);
});

test('unpersisted updates and locked sessions never expose new rights', async () => {
    const { db, c, pin, enrolled, b, publish } = await group();
    let locked = false;
    const guard = () => { if (locked) throw Error('locked'); };
    const stale = await openNetwork(pin, c, { ...db, async save() { throw Error('quota'); } }, guard);
    const share = await publish();
    await expect(stale.receive(b.publicKey, enrolled.digest, share)).rejects.toThrow('quota');
    expect(stale.shares).toEqual([]);
    const active = await openNetwork(pin, c, db, guard);
    await active.receive(b.publicKey, enrolled.digest, share);
    const lease = active.transfer(share);
    locked = true;
    expect(() => active.shares).toThrow('locked');
    expect(() => lease.guard()).toThrow('locked');
    await expect(active.catalogFor(b.publicKey, enrolled.digest)).rejects.toThrow('locked');
});

function checkpoint({ list, digest }: NetworkRoster) {
    return { epoch: list.epoch, digest };
}

test('an authenticated member can relay missed changes after restart without a vault or the administrator', async () => {
    const { a, admin, owner, enrolled, receiver, resume, pin, b, c, d, storage, invite } = await group();
    const late = await invite(storage);
    const three = await admin.changeMembers([...enrolled.list.members, await proveNetworkMember(pin, d, 3)]);
    const four = await admin.changeMembers(enrolled.list.members);
    const update = await admin.rosterFor(b.publicKey, checkpoint(enrolled));
    expect(update.changes.map(list => list.epoch)).toEqual([3, 4]);
    await expect(admin.rosterFor(b.publicKey, { epoch: 3, digest: nonce() })).rejects.toThrow('fork');
    expect(await owner.catchUp(a.publicKey, update)).toBe(four.digest);
    admin.close();
    const before = receiver.generation;
    const forwarded = await owner.rosterFor(c.publicKey, checkpoint(enrolled));
    expect(await receiver.catchUp(b.publicKey, forwarded)).toBe(four.digest);
    expect(receiver.generation).toBe(before + 1);
    receiver.close();
    const recovered = await resume();
    expect(recovered.roster.digest).toBe(four.digest);
    const suffix = await recovered.rosterFor(storage.publicKey, checkpoint(three));
    expect(suffix.changes).toEqual([four.list]);
    await late.acceptRoster(three.list);
    expect(await late.catchUp(c.publicKey, suffix)).toBe(four.digest);
    const same = await recovered.rosterFor(storage.publicKey, checkpoint(four));
    expect(same.changes).toEqual([]);
    expect(await late.catchUp(c.publicKey, same)).toBe(four.digest);
    expect(late.generation).toBe(3);
});

test('a corrupted suffix, missing epoch or divergent head cannot install even the first valid change', async () => {
    const { a, admin, enrolled, receiver, resume, c } = await group();
    const three = await admin.changeMembers(enrolled.list.members);
    const four = await admin.changeMembers(enrolled.list.members);
    const update = await admin.rosterFor(c.publicKey, checkpoint(enrolled));
    for (const altered of [
        { ...update, changes: [four.list] },
        { ...update, changes: [three.list, three.list], digest: three.digest },
        { ...update, changes: [three.list, { ...four.list, signature: nonce() + nonce() }] },
        { ...update, changes: [four.list, three.list] },
        { ...update, digest: nonce() },
        { ...update, epoch: 2 },
        { ...update, changes: new Array(2) }
    ]) {
        await expect(receiver.catchUp(a.publicKey, altered)).rejects.toThrow();
        expect(receiver.roster.digest).toBe(enrolled.digest);
        expect(receiver.generation).toBe(1);
        expect((await resume()).roster.digest).toBe(enrolled.digest);
    }
    const detached = structuredClone(update);
    const pending = receiver.catchUp(a.publicKey, detached);
    Object.assign(detached.changes[1], { signature: nonce() + nonce() });
    expect(await pending).toBe(four.digest);
    await expect(receiver.catchUp(a.publicKey, update)).rejects.toThrow();
});

test.each(['source', 'recipient'])('a re-admitted %s requires fresh enrollment, even under the same key', async side => {
    const { admin, enrolled, receiver, owner, a, c, b, pin } = await group();
    const returning = side === 'recipient' ? c : b;
    const three = await admin.changeMembers(enrolled.list.members.filter(m => m.deviceId !== returning.publicKey));
    const four = await admin.changeMembers([...three.list.members, await proveNetworkMember(pin, returning, 4)]);
    const rejoined = side === 'recipient' ? receiver : owner;
    const update = { ...checkpoint(four), changes: [three.list, four.list] };
    await expect(rejoined.catchUp(a.publicKey, update)).rejects.toThrow('admission changed');
    await expect(receiver.catchUp(b.publicKey, update)).rejects.toThrow('admission changed');
    await expect(admin.rosterFor(returning.publicKey, checkpoint(enrolled))).rejects.toThrow('admission changed');
    expect(receiver.roster.digest).toBe(enrolled.digest);
});

test('history cannot be served from a stale tab or read across a missing checkpoint', async () => {
    const { admin, receiver, enrolled, b, resume, a, c } = await group();
    const stored = await resume();
    const lease = stored.transfer(await stored.publish(nonce(), nonce()));
    const other = await resume();
    const three = await admin.changeMembers(enrolled.list.members);
    await other.acceptRoster(three.list);
    await expect(stored.rosterFor(b.publicKey, checkpoint(enrolled))).rejects.toThrow('network changed');
    expect(lease.signal.aborted).toBe(true);
    await expect(receiver.catchUp(a.publicKey, await admin.rosterFor(c.publicKey, checkpoint(enrolled))))
        .rejects.toThrow('network changed');
    const active = await resume();
    for (let i = 0; i < maxRosterChanges; i++) {
        await active.acceptRoster((await admin.changeMembers(enrolled.list.members)).list);
    }
    await expect(active.rosterFor(b.publicKey, checkpoint(enrolled))).rejects.toThrow('history unavailable');
    expect((await active.rosterFor(b.publicKey, checkpoint(three))).changes.length).toBe(maxRosterChanges);
});

test('a peer cannot forward unverified bytes from a damaged local history record', async () => {
    const { admin, receiver, enrolled, b, db, c, pin } = await group();
    await receiver.acceptRoster((await admin.changeMembers(enrolled.list.members)).list);
    await receiver.acceptRoster((await admin.changeMembers(enrolled.list.members)).list);
    const saved = (await db.read())!;
    const damaged = saved.previous!.map((entry, i) => i ? { ...entry, signature: nonce() + nonce() } : entry);
    const other = await openNetwork(pin, c, { ...db, async read() { return { ...saved, previous: damaged }; } }, allow);
    await expect(other.rosterFor(b.publicKey, checkpoint(enrolled))).rejects.toThrow('signature');
});

test('a damaged write cannot briefly grant new access or earn a receipt', async () => {
    const { admin, enrolled, a, c, db, pin } = await group();
    await admin.changeMembers(enrolled.list.members);
    const update = await admin.rosterFor(c.publicKey, checkpoint(enrolled));
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const checking = await openNetwork(pin, c, {
        ...db,
        async read() {
            const row = await db.read();
            if (!row || row.generation === 1) return row;
            started.resolve();
            await release.promise;
            return { ...row, state: { ...row.state, roster: enrolled.list } };
        }
    }, allow);
    const attempt = checking.catchUp(a.publicKey, update);
    await started.promise;
    expect(() => checking.roster).toThrow('network write pending');
    release.resolve();
    await expect(attempt).rejects.toThrow('network readback');
    expect(() => checking.shares).toThrow('network closed');
});
