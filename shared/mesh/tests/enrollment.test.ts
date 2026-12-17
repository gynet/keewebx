import { expect, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { approveEnrollment, beginEnrollment, vaultMembership } from '../src';

const signer = async () => identity(await generateIdentity());
const allow = () => {};

async function setup() {
    const [owner, first, second] = await Promise.all([signer(), signer(), signer()]);
    const id = nonce(), key = owner.publicKey;
    const registry = vaultMembership(id, key, null);
    const old = await registry.issue(owner, [
        { ...await registry.prove(first), capabilities: ['submit'] }
    ]);
    const membership = await registry.issue(owner, [
        { ...await registry.prove(second), capabilities: ['storage-only'] }
    ]);
    const join = beginEnrollment(id, key, second.publicKey, allow);
    const approve = () => approveEnrollment(owner, membership, second.publicKey, join.request, allow);
    return { owner, first, second, id, key, registry, old, membership, join, approve };
}

test('a new device can bootstrap directly from the current list without historical membership', async () => {
    const { join, approve, first, membership, second } = await setup();
    const reply = await approve();
    expect(JSON.stringify(reply)).not.toContain(first.publicKey);
    const verified = await join.accept(reply);
    expect(verified.checkpoint.epoch).toBe(2);
    expect(verified.checkpoint).toEqual(membership.checkpoint);
    verified.guard(second.publicKey)('storage-only');
    expect(() => verified.guard(second.publicKey)('read')).toThrow('access denied');
    await expect(join.accept(reply)).rejects.toThrow('enrollment reply');
});

test('an old signature cannot answer a fresh challenge or bootstrap another device, list or vault', async () => {
    const { id, key, second, first, old, join, approve } = await setup();
    const reply = await approve();
    for (const other of [
        beginEnrollment(id, key, second.publicKey, allow),
        beginEnrollment(id, key, first.publicKey, allow),
        beginEnrollment(nonce(), key, second.publicKey, allow),
        beginEnrollment(id, first.publicKey, second.publicKey, allow)
    ]) {
        await expect(other.accept(reply)).rejects.toThrow('signature');
    }
    await expect(join.accept({ ...reply, list: old.list })).rejects.toThrow();
    await expect(join.accept({ ...reply, digest: old.checkpoint.digest })).rejects.toThrow('signature');
    const attempts = await Promise.allSettled([join.accept(reply), join.accept(reply)]);
    expect(attempts.map(x => x.status).sort()).toEqual(['fulfilled', 'rejected']);
});

test('only the current owner may respond, and only to a current member', async () => {
    const { owner, first, second, registry, membership, join, approve } = await setup();
    await expect(approveEnrollment(first, membership, second.publicKey, join.request, allow))
        .rejects.toThrow('enrollment owner');
    await expect(approveEnrollment(owner, membership, first.publicKey, join.request, allow))
        .rejects.toThrow('unknown member');
    await registry.issue(owner, []);
    await expect(approve()).rejects.toThrow('access denied');
});

test('ending either session during verification stops enrollment', async () => {
    const { owner, second, key, id, membership, join } = await setup();
    let active = true;
    const guard = () => { if (!active) throw Error('session ended'); };
    const signing = approveEnrollment(owner, membership, second.publicKey, join.request, guard);
    active = false;
    await expect(signing).rejects.toThrow('session ended');
    active = true;
    const request = beginEnrollment(id, key, second.publicKey, guard);
    const reply = await approveEnrollment(owner, membership, second.publicKey, request.request, guard);
    const verifying = request.accept(reply);
    active = false;
    await expect(verifying).rejects.toThrow('session ended');
});
