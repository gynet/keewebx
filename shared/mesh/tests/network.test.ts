import { expect, test } from 'bun:test';
import { generateIdentity, identity, nonce, type Identity } from '@keewebx/crypto';
import { openNetwork, proveNetworkMember, type NetworkState, type NetworkStore, type ShareEvent } from '../src';
import { issueRoster } from '../src/network-roster';

const signer = async () => identity(await generateIdentity());
const allow = () => {};
function memory() {
    let saved: { generation: number; state: NetworkState } | undefined;
    const store: NetworkStore = {
        async read() { return structuredClone(saved); },
        async save(generation, state, guard) {
            guard();
            if ((saved?.generation ?? 0) !== generation) return false;
            saved = { generation: generation + 1, state: structuredClone(state) };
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
