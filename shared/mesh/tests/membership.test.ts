import { expect, test } from 'bun:test';
import { generateIdentity, hash, identity, nonce, verify, type Identity } from '@keewebx/crypto';
import {
    Permissions, vaultMembership, type MemberCapability, type MembershipAction, type MembershipCheckpoint,
    type SignedMembership, type VaultMember
} from '../src/index';

const device = () => generateIdentity().then(identity);
const badSignature = '0'.repeat(128);
const encode = (...parts: unknown[]) => new TextEncoder().encode(JSON.stringify(parts));

async function setup() {
    const vaultId = nonce();
    const [owner, phone, node] = await Promise.all([device(), device(), device()]);
    const ownerKey = owner.publicKey;
    const open = (checkpoint: MembershipCheckpoint | null = null) => vaultMembership(vaultId, ownerKey, checkpoint);
    const issuer = open();
    const [mobile, store] = await Promise.all([issuer.prove(phone), issuer.prove(node)]);
    const reader: VaultMember = { ...mobile, capabilities: ['read'] };
    const storage: VaultMember = { ...store, capabilities: ['storage-only'] };
    return { vaultId, owner, ownerKey, phone, node, open, issuer, reader, storage };
}

// Construct the transcript independently, including for invalid but correctly signed inputs.
function bytes({ vaultId, ownerKey, epoch, previousDigest, members }: SignedMembership) {
    return encode('kwx/membership/1', vaultId, ownerKey, epoch, previousDigest,
        members.map(m => [m.deviceId, m.capabilities]));
}

async function signed(signer: Identity, list: SignedMembership) {
    return { ...list, signature: await signer.sign(bytes(list)) };
}

test('canonical owner and device transcripts bind both pins and survive randomized signatures', async () => {
    const { vaultId, owner, ownerKey, open, issuer, phone, reader, storage } = await setup();
    const { list, checkpoint } = await issuer.issue(owner, [
        storage, { ...reader, capabilities: ['submit', 'read', 'forward'] }
    ]);
    expect(list.version).toBe(1);
    expect(list.previousDigest).toBeNull();
    expect(list.members.map(m => m.deviceId)).toEqual([storage.deviceId, reader.deviceId].sort());
    expect(list.members.find(m => m.deviceId === reader.deviceId)?.capabilities).toEqual(['forward', 'read', 'submit']);
    expect(checkpoint).toEqual({ vaultId, ownerKey, epoch: 1, digest: await hash(bytes(list).buffer) });
    await verify(ownerKey, bytes(list), list.signature);
    await verify(phone.publicKey, encode('kwx/membership-device/1', vaultId, ownerKey, phone.publicKey), reader.proof);

    const receiver = open();
    const first = await receiver.accept(JSON.parse(JSON.stringify(list)));
    const guard = first.guard(phone.publicKey);
    const repeat = await open().issue(owner, [
        { ...await issuer.prove(phone), capabilities: ['read', 'forward', 'submit'] }, storage
    ]);
    expect(repeat.checkpoint).toEqual(checkpoint);
    expect(await receiver.accept(repeat.list)).toBe(first);
    guard('submit');
});

test('only explicit data grants apply and bilateral grants remain independent', async () => {
    const { issuer, owner, ownerKey, phone, reader, storage, open } = await setup();
    const stranger = (await device()).publicKey;
    const forwarder = { ...await issuer.prove(await device()), capabilities: ['forward'] as const };
    const writer = { ...await issuer.prove(await device()), capabilities: ['submit'] as const };
    const { list } = await issuer.issue(owner, [reader, storage, writer, forwarder]);
    const verified = await open().accept(list);
    const bilateral = new Permissions();
    const apply = bilateral.grant(list.vaultId, stranger, ['apply']);
    const actions: MembershipAction[] = ['read', 'submit', 'forward', 'storage-only', 'manage'];
    for (const [peer, allowed] of [
        [reader.deviceId, 'read'], [storage.deviceId, 'storage-only'], [writer.deviceId, 'submit'],
        [forwarder.deviceId, 'forward'], [ownerKey, 'manage'], [stranger, undefined]
    ] as const) {
        for (const action of actions) {
            if (action === allowed) verified.guard(peer)(action);
            else expect(() => verified.guard(peer)(action)).toThrow('access denied');
        }
        expect(() => verified.guard(peer)('apply' as MembershipAction)).toThrow('access denied');
    }
    await expect(issuer.issue(phone, [reader])).rejects.toThrow();
    await expect(issuer.issue({ ...phone, publicKey: ownerKey }, [reader])).rejects.toThrow();
    const next = await issuer.issue(owner, [{ ...await issuer.prove(owner), capabilities: ['submit'] }]);
    next.guard(ownerKey)('submit');
    next.guard(ownerKey)('manage');
    apply('apply');
});

test('neither the first list nor a replacement can choose the owner or the vault', async () => {
    const { issuer, owner, ownerKey, phone, reader, vaultId, open } = await setup();
    const { list } = await issuer.issue(owner, [reader]);
    const otherVault = vaultMembership(nonce(), ownerKey, null);
    const otherOwner = vaultMembership(vaultId, phone.publicKey, null);
    for (const receiver of [otherVault, otherOwner]) {
        await expect(receiver.accept(list)).rejects.toThrow();
    }
    for (const id of ['', 'work.kdbx', 'a'.repeat(63), 'A'.repeat(64)]) {
        expect(() => vaultMembership(id, ownerKey, null)).toThrow();
    }
    expect(() => vaultMembership(vaultId, '', null)).toThrow();
    expect(() => vaultMembership(vaultId, nonce(), null)).toThrow();
    const receiver = open();
    const foreign = await otherOwner.issue(phone, []);
    const wrongVault = await otherVault.issue(owner, []);
    for (const candidate of [foreign.list, wrongVault.list, await signed(phone, list)]) {
        await expect(receiver.accept(candidate)).rejects.toThrow();
    }
    const before = await receiver.accept(list);
    await expect(receiver.accept((await otherOwner.issue(phone, [])).list)).rejects.toThrow();
    await expect(receiver.accept((await otherVault.issue(owner, [])).list)).rejects.toThrow();
    before.guard(reader.deviceId)('read');
});

test('a signed list requires valid proof for every exact device, vault and owner', async () => {
    const { issuer, vaultId, ownerKey, owner, phone, node, reader, storage, open } = await setup();
    const { list } = await issuer.issue(owner, [reader]);
    const receiver = open();
    const active = await receiver.accept(list);
    const peer = reader.deviceId;
    const crossVault = await vaultMembership(nonce(), ownerKey, null).prove(phone);
    const crossOwner = await vaultMembership(vaultId, node.publicKey, null).prove(phone);
    for (const change of [
        crossVault, crossOwner, { proof: storage.proof }, { proof: badSignature },
        { deviceId: '04' + '0'.repeat(128) }, { deviceId: peer.slice(2) },
        { proof: await phone.sign(encode('kwx/pair/1', vaultId, ownerKey, peer)) }
    ]) {
        const members = [{ ...reader, ...change }];
        await expect(issuer.issue(owner, members)).rejects.toThrow();
        await expect(open().accept(await signed(owner, { ...list, members }))).rejects.toThrow();
    }
    for (const change of [
        { signature: badSignature }, { signature: await owner.sign(encode('kwx/revision/1', vaultId)) },
        { members: [] }, { members: [storage] }, { members: [{ ...reader, capabilities: ['submit'] as const }] },
        { members: [{ ...reader, proof: storage.proof }] }
    ]) {
        await expect(receiver.accept({ ...list, ...change })).rejects.toThrow();
    }
    expect(await receiver.accept(list)).toBe(active);
});

test('reject malformed or ambiguous grants even under a valid owner signature', async () => {
    const { owner, issuer, reader, storage, open } = await setup();
    const { list } = await issuer.issue(owner, [reader, storage]);
    const ownerProof = await issuer.prove(owner);
    for (const members of [
        [reader, reader], [...list.members].reverse(), [{ ...ownerProof, capabilities: ['storage-only'] }],
        ...[[], ['apply'], ['manage'], ['read', 'read'], ['submit', 'read'],
            ['read', 'storage-only'], ['forward', 'storage-only'], ['storage-only', 'submit']]
            .map(capabilities => [{ ...reader, capabilities }])
    ]) {
        const invalid = await signed(owner, { ...list, members: members as VaultMember[] });
        await expect(open().accept(invalid)).rejects.toThrow();
    }
    await expect(issuer.issue(owner, [reader, reader])).rejects.toThrow();
    const accessor = Object.defineProperty({ ...list }, 'members', { get: () => list.members });
    await expect(open().accept(accessor)).rejects.toThrow('fields');
    for (const change of [
        { version: 2 }, { extra: true }, { epoch: 0 }, { epoch: -1 }, { epoch: 1.5 }, { epoch: '1' },
        { epoch: Number.MAX_SAFE_INTEGER + 1 }, { previousDigest: nonce() }, { previousDigest: undefined },
        { signature: 'x'.repeat(128) }, { signature: null }, { members: null }, { members: new Array(1) },
        { members: Object.assign([...list.members], { toJSON: () => [] }) },
        { members: Array(65).fill(reader) }, { members: [null] }, { members: [{ ...reader, manage: true }] },
        { members: [{ ...reader, capabilities: new Array(1) }] }
    ]) {
        await expect(open().accept({ ...list, ...change } as SignedMembership)).rejects.toThrow();
    }
    await expect(open().accept(null as unknown as SignedMembership)).rejects.toThrow();
});

test('a full list round trips and an oversized replacement is rejected before signing', async () => {
    const { issuer, owner, open } = await setup();
    const members = await Promise.all(Array.from({ length: 64 }, async () => ({
        ...await issuer.prove(await device()), capabilities: ['read'] as const
    })));
    const full = await issuer.issue(owner, members);
    const admitted = await open().accept(full.list);
    expect(admitted.list.members).toHaveLength(64);
    const extra = { ...await issuer.prove(await device()), capabilities: ['read'] as const };
    await expect(issuer.issue(owner, [...members, extra])).rejects.toThrow('size');
    full.guard(members[0].deviceId)('read');
});

test('rotation invalidates every old guard, including unchanged grants and later regrants', async () => {
    const { issuer, owner, ownerKey, reader, storage, open } = await setup();
    const receiver = open();
    const first = await receiver.accept((await issuer.issue(owner, [reader, storage])).list);
    const read = first.guard(reader.deviceId);
    const store = first.guard(storage.deviceId);
    const manage = first.guard(ownerKey);
    const second = await receiver.accept((await issuer.issue(owner, [storage])).list);
    expect(second.list.epoch).toBe(2);
    expect(second.list.previousDigest).toBe(first.checkpoint.digest);
    expect(() => second.guard(reader.deviceId)('read')).toThrow();
    expect(() => first.guard(storage.deviceId)('storage-only')).toThrow();
    expect(() => read('read')).toThrow();
    expect(() => store('storage-only')).toThrow();
    expect(() => manage('manage')).toThrow();
    const replacement = second.guard(storage.deviceId);
    const third = await receiver.accept((await issuer.issue(owner, [reader, storage])).list);
    third.guard(reader.deviceId)('read');
    expect(() => read('read')).toThrow();
    expect(() => replacement('storage-only')).toThrow();
    const empty = await receiver.accept((await issuer.issue(owner, [])).list);
    empty.guard(ownerKey)('manage');
    expect(() => empty.guard(reader.deviceId)('read')).toThrow();
});

test('rollback, forks, broken links and gaps fail without replacing the current head', async () => {
    const { issuer, owner, reader, storage, open } = await setup();
    const first = await issuer.issue(owner, [reader]);
    const second = await issuer.issue(owner, [storage]);
    const third = await issuer.issue(owner, []);
    const fork = await open(first.checkpoint).issue(owner, [reader, storage]);
    const forkTip = await open(fork.checkpoint).issue(owner, []);
    const receiver = open();
    await expect(receiver.accept(second.list)).rejects.toThrow('chain');
    const before = await receiver.accept(first.list);
    await expect(receiver.accept(third.list)).rejects.toThrow('chain');
    await expect(receiver.accept(await signed(owner, { ...third.list, previousDigest: first.checkpoint.digest })))
        .rejects.toThrow('chain');
    for (const previousDigest of [null, 'invalid', nonce()]) {
        await expect(receiver.accept(await signed(owner, { ...second.list, previousDigest }))).rejects.toThrow();
    }
    before.guard(reader.deviceId)('read');
    const current = await receiver.accept(second.list);
    await expect(receiver.accept(first.list)).rejects.toThrow('chain');
    await expect(receiver.accept(fork.list)).rejects.toThrow('fork');
    await expect(receiver.accept(forkTip.list)).rejects.toThrow('chain');
    await expect(receiver.accept({ ...third.list, previousDigest: fork.checkpoint.digest })).rejects.toThrow('signature');
    expect(await receiver.accept(second.list)).toBe(current);
    current.guard(storage.deviceId)('storage-only');
    expect((await receiver.accept(third.list)).checkpoint).toEqual(third.checkpoint);
});

test('restart needs a matching trusted checkpoint and still verifies the signed list', async () => {
    const { issuer, reader, storage, owner, open } = await setup();
    const first = await issuer.issue(owner, [reader]);
    const second = await issuer.issue(owner, [storage]);
    const third = await issuer.issue(owner, []);
    const fork = await open(first.checkpoint).issue(owner, [reader]);
    const saved = JSON.parse(JSON.stringify(second.checkpoint));
    const receiver = open(saved);
    Object.assign(saved, first.checkpoint);
    await expect(receiver.accept(first.list)).rejects.toThrow('chain');
    await expect(receiver.accept(fork.list)).rejects.toThrow('fork');
    await expect(receiver.accept({ ...second.list, signature: badSignature })).rejects.toThrow();
    const restored = await receiver.accept(second.list);
    const guard = restored.guard(storage.deviceId);
    await receiver.accept(third.list);
    expect(() => guard('storage-only')).toThrow();
    expect((await open(second.checkpoint).accept(third.list)).checkpoint).toEqual(third.checkpoint);
    for (const change of [
        { vaultId: nonce() }, { ownerKey: reader.deviceId }, { epoch: 0 }, { epoch: 1.5 }, { digest: '' },
        { epoch: Number.MAX_SAFE_INTEGER + 1 }, { digest: undefined }
    ]) {
        expect(() => open({ ...second.checkpoint, ...change } as MembershipCheckpoint)).toThrow();
    }
    const last = open({ ...second.checkpoint, epoch: Number.MAX_SAFE_INTEGER });
    await expect(last.issue(owner, [])).rejects.toThrow();
});

test('mutable input is detached before verification or signing and published state is deeply frozen', async () => {
    const { issuer, reader, storage, owner, open } = await setup();
    const capabilities: MemberCapability[] = ['read'];
    const members = [{ ...reader, capabilities }];
    const pending = issuer.issue(owner, members);
    capabilities.push('submit');
    members.pop();
    const issued = await pending;
    const input = JSON.parse(JSON.stringify(issued.list));
    const verifying = open().accept(input);
    input.members[0].capabilities.push('submit');
    Object.assign(input.members[0], storage);
    input.members.length = 0;
    input.epoch++;
    input.signature = badSignature;
    const verified = await verifying;
    expect(verified.list).toEqual(issued.list);
    for (const state of [issued, verified]) {
        const { list, checkpoint } = state;
        for (const object of [state, checkpoint, list, list.members, list.members[0], list.members[0].capabilities]) {
            expect(Object.isFrozen(object)).toBe(true);
        }
        state.guard(reader.deviceId)('read');
        expect(() => state.guard(reader.deviceId)('submit')).toThrow();
        expect(() => state.guard(storage.deviceId)('storage-only')).toThrow();
    }
});

test('concurrent verification admits only one branch and repeats converge on one snapshot', async () => {
    const { issuer, owner, reader, storage, open } = await setup();
    const root = await issuer.issue(owner, []);
    const left = await issuer.issue(owner, [reader]);
    const right = await open(root.checkpoint).issue(owner, [storage]);
    const receiver = open();
    const [a, b] = await Promise.all([receiver.accept(root.list), receiver.accept(root.list)]);
    expect(a).toBe(b);
    const results = await Promise.allSettled([receiver.accept(left.list), receiver.accept(right.list)]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    for (const result of results) {
        if (result.status === 'fulfilled') expect(await receiver.accept(result.value.list)).toBe(result.value);
        else expect(result.reason.message).toContain('fork');
    }
});

test('a signer cannot substitute a different transcript or advance the head on failure', async () => {
    const { issuer, owner, reader } = await setup();
    const signer: Identity = {
        publicKey: owner.publicKey,
        sign(data) {
            data.fill(0);
            return owner.sign(data);
        }
    };
    await expect(issuer.issue(signer, [reader])).rejects.toThrow('signature');
    expect((await issuer.issue(owner, [])).list.epoch).toBe(1);
});
