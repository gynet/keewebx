import { expect, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { maxCheckpoints, maxRosterChanges, openNetwork, proveNetworkMember, type NetworkStore } from '../src';
import { issueRoster } from '../src/network-roster';
import { allow, memory, signer } from './network-fixture';

async function offline(gap = maxRosterChanges + 1) {
    const [a, b, c] = await Promise.all([signer(), signer(), signer()]);
    const pin = { networkId: nonce(), adminKey: a.publicKey };
    const authority = memory(), replica = memory();
    const admin = await openNetwork(pin, a, authority, allow, 'create');
    const initial = admin.roster;
    const base = await admin.changeMembers([...initial.list.members,
        await proveNetworkMember(pin, b, 2), await proveNetworkMember(pin, c, 2)]);
    const receiver = await openNetwork(pin, b, replica, allow, { roster: base.list, digest: base.digest });
    for (let i = 0; i < gap; i++) await admin.changeMembers(base.list.members);
    const resume = (store = replica) => openNetwork(pin, b, store, allow);
    const request = () => receiver.beginRecovery(a.publicKey, allow);
    return { a, b, c, pin, admin, initial, authority, replica, base, receiver, resume, request };
}

test('only a live administrator can bridge a long gap, preserving removals, stops and unrelated shares', async () => {
    const { a, b, c, pin, admin, authority, replica, receiver, base, resume, request } = await offline();
    const visible = await receiver.publish(nonce(), nonce());
    const removed = await receiver.publish(nonce(), nonce());
    const stopped = await receiver.publish(nonce(), nonce());
    await receiver.stop(stopped);
    await receiver.setRemoved(removed, true);
    const lease = receiver.transfer(visible);
    const before = receiver.generation;
    const attempt = request();
    await expect(admin.rosterFor(b.publicKey, attempt.request)).rejects.toThrow('history unavailable');
    expect(() => receiver.beginRecovery(c.publicKey, allow)).toThrow('administrator');
    await expect(receiver.recoveryFor(c.publicKey, attempt.request, allow)).rejects.toThrow('administrator');
    await admin.publish(nonce(), nonce());
    const expected = admin.roster.digest;
    admin.close();
    const restarted = await openNetwork(pin, a, authority, allow);
    const reply = await restarted.recoveryFor(b.publicKey, attempt.request, allow);
    expect(Object.keys(reply).sort()).toEqual(['list', 'signature']);
    expect(await attempt.install(reply)).toBe(expected);
    expect(receiver.generation).toBe(before + 1);
    expect(lease.signal.aborted).toBe(true);
    const saved = (await replica.read())!;
    expect(saved.previous).toBeUndefined();
    expect(saved.checkpoints).toBeUndefined();
    const reopened = await resume();
    expect(reopened.shares).toEqual([visible]);
    expect(() => reopened.transfer(removed)).toThrow('removed');
    await reopened.receive(a.publicKey, expected, stopped);
    expect(reopened.shares).toEqual([visible]);
    await reopened.setRemoved(removed, false);
    expect(reopened.shares).toContainEqual(removed);
    // The receipt may have been lost. The normal exchange makes no write.
    const prior = reopened.generation;
    const same = await restarted.rosterFor(b.publicKey, { epoch: reply.list.epoch, digest: expected });
    expect(await reopened.catchUp(a.publicKey, same)).toBe(expected);
    expect(reopened.generation).toBe(prior);
    await restarted.changeMembers(base.list.members);
    const next = await restarted.rosterFor(b.publicKey, { epoch: reply.list.epoch, digest: expected });
    await reopened.catchUp(a.publicKey, next);
    expect((await replica.read())?.previous).toEqual([reply.list]);
});

test('an administrator rejects a real signed fork, a missing index and tampered checkpoint storage', async () => {
    const { a, b, c, pin, initial, admin, authority, request } = await offline();
    const fork = await issueRoster(pin, a, initial, admin.roster.list.members.filter(m => m.deviceId !== c.publicKey));
    const challenge = request().request;
    await expect(admin.recoveryFor(b.publicKey, { ...challenge, digest: fork.digest }, allow)).rejects.toThrow('fork');
    const saved = (await authority.read())!;
    const index = saved.checkpoints!;
    const bad = [...index.digests];
    bad[1] = fork.digest;
    for (const checkpoints of [undefined, { ...index, digests: bad }, { ...index, signature: nonce() + nonce() }]) {
        const store: NetworkStore = { ...authority, async read() { return { ...saved, checkpoints }; } };
        const other = await openNetwork(pin, a, store, allow);
        await expect(other.recoveryFor(b.publicKey, { ...challenge, digest: fork.digest }, allow)).rejects.toThrow();
    }
});

test('a damaged index cannot authorize recovery or prevent revocation, and lost index writes fail readback', async () => {
    const { a, b, c, pin, authority, request, base, admin } = await offline();
    const saved = (await authority.read())!;
    const damaged = { ...saved, checkpoints: { ...saved.checkpoints!, signature: nonce() + nonce() } };
    const repaired = await openNetwork(pin, a, {
        ...authority,
        async read() {
            const row = (await authority.read())!;
            return row.generation === saved.generation ? damaged : row;
        }
    }, allow);
    const known = request().request;
    await expect(repaired.recoveryFor(b.publicKey, known, allow)).rejects.toThrow('signature');
    const reduced = await repaired.changeMembers(base.list.members.filter(m => m.deviceId !== c.publicKey));
    expect(reduced.member(c.publicKey)).toBeUndefined();
    expect((await authority.read())?.checkpoints?.digests).toEqual([admin.roster.digest]);
    await expect(repaired.recoveryFor(b.publicKey, known, allow)).rejects.toThrow('fork');
    const broken = await openNetwork(pin, a, {
        ...authority,
        async read() {
            const row = (await authority.read())!;
            return row.generation === repaired.generation ? row : { ...row, checkpoints: undefined };
        }
    }, allow);
    await expect(broken.changeMembers(reduced.list.members)).rejects.toThrow('checkpoint readback');
    expect(() => broken.roster).toThrow('closed');
});

test('ordinary gaps must verify every change and out-of-range requests cannot skip the retained history', async () => {
    const { admin, request, b, base } = await offline(maxRosterChanges);
    const known = request().request;
    await expect(admin.recoveryFor(b.publicKey, known, allow)).rejects.toThrow('range');
    expect((await admin.rosterFor(b.publicKey, known)).changes).toHaveLength(maxRosterChanges);
    await admin.changeMembers(base.list.members);
    for (const invalid of [{ epoch: 0 }, { epoch: 1.5 }, { epoch: -maxCheckpoints },
        { challenge: '' }, { digest: '' }, { epoch: admin.roster.list.epoch }]) {
        await expect(admin.recoveryFor(b.publicKey, { ...known, ...invalid }, allow)).rejects.toThrow('range');
    }
});

test('a recovery cannot revive a removed device even after re-admission with its original signing key', async () => {
    const { admin, request, b, pin, receiver, base } = await offline();
    const { request: challenge } = request();
    const without = await admin.changeMembers(base.list.members.filter(m => m.deviceId !== b.publicKey));
    await expect(admin.recoveryFor(b.publicKey, challenge, allow)).rejects.toThrow('unauthorized');
    const back = await proveNetworkMember(pin, b, without.list.epoch + 1);
    await admin.changeMembers([...without.list.members, back]);
    await expect(admin.recoveryFor(b.publicKey, challenge, allow)).rejects.toThrow('admission changed');
    expect(receiver.roster.digest).toBe(base.digest);
});

test('a reply is bound to one challenge, recipient, checkpoint and exact head', async () => {
    const { admin, request, b, c, receiver, base } = await offline();
    const first = request();
    const wrongDevice = await admin.recoveryFor(c.publicKey, first.request, allow);
    await expect(first.install(wrongDevice)).rejects.toThrow('signature');
    const second = request();
    const reply = await admin.recoveryFor(b.publicKey, second.request, allow);
    const stale = request();
    await expect(stale.install(reply)).rejects.toThrow('signature');
    const third = request();
    const signed = await admin.recoveryFor(b.publicKey, third.request, allow);
    const next = await admin.changeMembers(base.list.members);
    await expect(third.install({ ...signed, list: next.list })).rejects.toThrow('signature');
    expect(receiver.generation).toBe(1);
    const installing = second.install(reply);
    await expect(second.install(reply)).rejects.toThrow('recovery reply');
    await installing;
    await expect(second.install(reply)).rejects.toThrow('recovery reply');
    expect(receiver.generation).toBe(2);
});

test('an administrator losing its generation while signing cannot authorize a stale request', async () => {
    const { admin, a, b, base, request, pin, authority } = await offline();
    const stale = await openNetwork(pin, {
        ...a, async sign(data) {
            await admin.changeMembers(base.list.members.filter(m => m.deviceId !== b.publicKey));
            return a.sign(data);
        }
    }, authority, allow);
    await expect(stale.recoveryFor(b.publicKey, request().request, allow)).rejects.toThrow('network changed');
    expect(() => stale.roster).toThrow('closed');
});

test('lock, concurrent local edits and damaged readback prevent a recovery receipt', async () => {
    const { admin, a, b, base, request, receiver, resume, replica } = await offline();
    let locked = false;
    const pending = receiver.beginRecovery(a.publicKey, () => { if (locked) throw Error('locked'); });
    const answer = await admin.recoveryFor(b.publicKey, pending.request, allow);
    locked = true;
    await expect(pending.install(answer)).rejects.toThrow('locked');
    const stale = request();
    const signed = await admin.recoveryFor(b.publicKey, stale.request, allow);
    const tab = await resume();
    const local = await tab.publish(nonce(), nonce());
    await expect(stale.install(signed)).rejects.toThrow('network changed');
    expect(tab.roster.digest).toBe(base.digest);
    const broken = await resume({
        ...replica,
        async read() {
            const row = (await replica.read())!;
            return row.generation <= 2 ? row : { ...row, state: { ...row.state, roster: base.list } };
        }
    });
    const attempt = broken.beginRecovery(a.publicKey, allow);
    await expect(attempt.install(await admin.recoveryFor(b.publicKey, attempt.request, allow)))
        .rejects.toThrow('network readback');
    expect(() => broken.roster).toThrow('closed');
    expect((await resume()).shares).toEqual([local]);
});
