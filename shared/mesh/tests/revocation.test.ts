import { expect, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { removeMember, vaultMembership, verifyRevocation } from '../src';

const signer = async () => identity(await generateIdentity());

async function setup() {
    const [owner, member, sibling] = await Promise.all([signer(), signer(), signer()]);
    const vault = nonce(), key = owner.publicKey, peer = member.publicKey;
    const issuer = vaultMembership(vault, key, null);
    const membership = await issuer.issue(owner, [
        { ...await issuer.prove(member), capabilities: ['submit', 'read'] },
        { ...await issuer.prove(sibling), capabilities: ['storage-only'] }
    ]);
    return { vault, owner, member, sibling, issuer, membership, key, peer };
}

test('a removal attests only to the affected vault, device, owner and new epoch', async () => {
    const { owner, peer, membership, vault, key, sibling } = await setup();
    const { next, notice } = await removeMember(owner, membership, peer);
    expect(next.list.members.map(m => m.deviceId)).toEqual([sibling.publicKey]);
    expect(next.checkpoint.epoch).toBe(2);
    expect(next.list.previousDigest).toBe(membership.checkpoint.digest);
    expect(notice.epoch).toBe(next.checkpoint.epoch);
    expect(Object.keys(notice).sort()).toEqual(['deviceId', 'epoch', 'ownerKey', 'signature', 'vaultId']);
    expect(JSON.stringify(notice)).not.toContain(sibling.publicKey);
    const verified = await verifyRevocation(vault, key, peer, notice);
    expect(Object.isFrozen(verified)).toBe(true);
    expect(verified).toEqual(notice);
});

test('another vault, device, owner, epoch or forged statement cannot withdraw access', async () => {
    const { vault, owner, key, peer, membership, sibling } = await setup();
    const { notice } = await removeMember(owner, membership, peer);
    for (const patch of [
        { vaultId: nonce() }, { ownerKey: sibling.publicKey }, { deviceId: sibling.publicKey },
        { epoch: 3 }, { epoch: Number.MAX_SAFE_INTEGER + 1 }, { epoch: 1 }, { signature: '0'.repeat(128) }
    ]) {
        const tampered = { ...notice, ...patch };
        await expect(verifyRevocation(tampered.vaultId, tampered.ownerKey, tampered.deviceId, tampered)).rejects.toThrow();
    }
    await expect(verifyRevocation(vault, key, sibling.publicKey, notice)).rejects.toThrow('revocation target');
});

test('only the owner can remove an existing non-owner and a concurrent change cancels signing', async () => {
    const { owner, peer, membership, member, sibling, key, issuer } = await setup();
    await expect(removeMember(member, membership, sibling.publicKey)).rejects.toThrow('revocation owner');
    await expect(removeMember(owner, membership, key)).rejects.toThrow('revocation owner');
    await expect(removeMember(owner, membership, (await signer()).publicKey)).rejects.toThrow('unknown member');
    await expect(removeMember({
        publicKey: key,
        async sign(data) {
            await issuer.issue(owner, []);
            return owner.sign(data);
        }
    }, membership, peer)).rejects.toThrow('access denied');
});
