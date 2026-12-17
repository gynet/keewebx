import { expect, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { introduce, vaultMembership, verifyIntroduction } from '../src';

const signer = async () => identity(await generateIdentity());

async function scenario() {
    const [owner, a, b, c, store, sender] = await Promise.all(Array.from({ length: 6 }, signer));
    const issuer = vaultMembership(nonce(), owner.publicKey, null);
    const members = [
        ...await Promise.all([a, b, c].map(async member =>
            ({ ...await issuer.prove(member), capabilities: ['read'] as const }))),
        { ...await issuer.prove(store), capabilities: ['storage-only'] as const },
        { ...await issuer.prove(sender), capabilities: ['submit', 'forward'] as const }
    ];
    const roster = await issuer.issue(owner, members);
    return { owner, issuer, roster, members, a: a.publicKey, b: b.publicKey, c: c.publicKey,
        other: [store.publicKey, sender.publicKey, owner.publicKey], impostor: c };
}

test('the owner can introduce two readers without authorizing another action', async () => {
    const { owner, roster, a, b, c, other, impostor } = await scenario();
    const ticket = await introduce(owner, roster, b, a);
    expect(await verifyIntroduction(roster, a, b, ticket)).toEqual(ticket);
    expect(await verifyIntroduction(roster, b, a, ticket)).toEqual(ticket);
    expect((await introduce(owner, roster, a, c)).secret).not.toBe(ticket.secret);
    expect(() => roster.guard(a)('submit')).toThrow();
    expect(() => roster.guard(b)('forward')).toThrow();
    await expect(introduce(impostor, roster, a, b)).rejects.toThrow('introduction owner');
    for (const key of [...other, a, (await signer()).publicKey]) {
        await expect(introduce(owner, roster, a, key)).rejects.toThrow();
        await expect(verifyIntroduction(roster, key, a, ticket)).rejects.toThrow();
    }
});

test('a third reader cannot substitute an endpoint, contact secret or membership epoch', async () => {
    const { owner, issuer, roster, members, a, b, c } = await scenario();
    const ticket = await introduce(owner, roster, a, b);
    await expect(verifyIntroduction(roster, b, c, ticket)).rejects.toThrow('introduction fields');
    const [first, second] = [a, c].sort();
    await expect(verifyIntroduction(roster, a, c, { ...ticket, first, second })).rejects.toThrow('signature');
    await expect(verifyIntroduction(roster, a, b, { ...ticket, secret: nonce() })).rejects.toThrow('signature');
    const renewed = await issuer.issue(owner, members);
    await expect(verifyIntroduction(renewed, a, b, ticket)).rejects.toThrow('introduction fields');
    await expect(verifyIntroduction(renewed, a, b, { ...ticket, digest: renewed.checkpoint.digest }))
        .rejects.toThrow('signature');
    expect((await introduce(owner, renewed, a, b)).secret).not.toBe(ticket.secret);
});

test('rotating the list during signing invalidates a pending introduction', async () => {
    const { owner, issuer, roster, members, a, b } = await scenario();
    await expect(introduce({
        publicKey: owner.publicKey,
        async sign(message) {
            const signature = await owner.sign(message);
            await issuer.issue(owner, members.filter(m => m.deviceId !== b));
            return signature;
        }
    }, roster, a, b)).rejects.toThrow('access denied');
});
