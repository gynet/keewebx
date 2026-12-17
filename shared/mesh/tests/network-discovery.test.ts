import { expect, test } from 'bun:test';
import { createECDH, hkdfSync } from 'node:crypto';
import {
    checkDiscoveryKeys, deriveDiscoverySecret, generateDiscoveryKeys, generateIdentity, nonce
} from '@keewebx/crypto';
import { maxRosterBytes, memberSecret, proveNetworkMember } from '../src';
import { issueRoster, verifyRoster } from '../src/network-roster';
import { maxMembers } from '../src/validation';
import { signer } from './network-fixture';

async function guest() {
    const [device, keys] = await Promise.all([signer(), generateDiscoveryKeys()]);
    return { device, keys, id: device.publicKey };
}

async function group() {
    const [admin, b, c] = await Promise.all([signer(), guest(), guest()]);
    const pin = { networkId: nonce(), adminKey: admin.publicKey };
    const founder = await proveNetworkMember(pin, admin, 1);
    const initial = await issueRoster(pin, admin, undefined, [founder]);
    const first = await proveNetworkMember(pin, b.device, 2, 'member', b.keys.publicKey);
    const second = await proveNetworkMember(pin, c.device, 2, 'member', c.keys.publicKey);
    const roster = await issueRoster(pin, admin, initial, [founder, first, second]);
    return { admin, pin, founder, initial, b, c, first, second, roster };
}

test('Web Crypto discovery agrees with an independent P-256 and HKDF implementation', async () => {
    const local = await generateDiscoveryKeys();
    const remote = createECDH('prime256v1');
    const peer = remote.generateKeys('hex', 'uncompressed');
    const salt = nonce();
    const info = new TextEncoder().encode('discovery interoperability');
    const shared = remote.computeSecret(Buffer.from(local.publicKey, 'hex'));
    const expected = hkdfSync('sha256', shared, Buffer.from(salt, 'hex'), info, 32);
    const actual = await deriveDiscoverySecret(local.privateKey, peer, salt, info);
    expect(actual === Buffer.from(expected).toString('hex')).toBe(true);
    expect(await deriveDiscoverySecret(local.privateKey, peer, nonce(), info) === actual).toBe(false);
    expect(await deriveDiscoverySecret(local.privateKey, peer, salt, info.slice(1)) === actual).toBe(false);
});

test('a swapped or exportable private key cannot pass readback and signing keys cannot perform agreement', async () => {
    const keys = await generateDiscoveryKeys();
    await checkDiscoveryKeys(keys);
    expect(keys.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('pkcs8', keys.privateKey)).rejects.toThrow();
    const other = await generateDiscoveryKeys();
    await expect(checkDiscoveryKeys({ ...keys, privateKey: other.privateKey })).rejects.toThrow('mismatch');
    const extractable = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    for (const { privateKey } of [extractable, await generateIdentity()]) {
        await expect(checkDiscoveryKeys({ ...keys, privateKey })).rejects.toThrow('key protection');
    }
});

test('a contact survives unrelated changes and rotates after removal and readmission', async () => {
    const { pin, admin, roster, b, c } = await group();
    const first = await memberSecret(roster, b.id, c.id, b.keys);
    expect(await memberSecret(roster, c.id, b.id, c.keys) === first).toBe(true);
    const d = await guest();
    const fourth = await proveNetworkMember(pin, d.device, 3, 'storage-only', d.keys.publicKey);
    const next = await issueRoster(pin, admin, roster, [...roster.list.members, fourth]);
    expect(await memberSecret(next, b.id, c.id, b.keys) === first).toBe(true);
    expect(await memberSecret(next, b.id, d.id, b.keys) === first).toBe(false);
    await expect(memberSecret(next, b.id, c.id, d.keys)).rejects.toThrow('missing discovery key');
    for (const peer of [b.id, admin.publicKey, nonce()]) {
        await expect(memberSecret(next, b.id, peer, b.keys)).rejects.toThrow('endpoints');
    }
    const without = await issueRoster(pin, admin, next, next.list.members.filter(m => m.deviceId !== c.id));
    await expect(memberSecret(without, b.id, c.id, b.keys)).rejects.toThrow('endpoints');
    const fresh = await generateDiscoveryKeys();
    const back = await proveNetworkMember(pin, c.device, 5, 'member', fresh.publicKey);
    const final = await issueRoster(pin, admin, without, [...without.list.members, back]);
    const now = await memberSecret(final, b.id, c.id, b.keys);
    expect(now === first).toBe(false);
    expect(await memberSecret(final, c.id, b.id, fresh) === now).toBe(true);
    await expect(memberSecret(final, c.id, b.id, c.keys)).rejects.toThrow('missing discovery key');
});

test('both signatures bind each discovery point and one admission cannot silently change it', async () => {
    const { pin, admin, initial, roster, founder, first, b, c } = await group();
    const replacement = await generateDiscoveryKeys();
    const forged = { ...first, discoveryKey: replacement.publicKey };
    await expect(issueRoster(pin, admin, initial, [founder, forged])).rejects.toThrow('signature');
    const members = roster.list.members.map(m => m.deviceId === b.id ? forged : m);
    await expect(verifyRoster(pin, { ...roster.list, members })).rejects.toThrow('signature');
    await expect(verifyRoster(pin, { ...roster.list, version: 1 })).rejects.toThrow('version');
    const switched = await proveNetworkMember(pin, b.device, 2, 'member', replacement.publicKey);
    await expect(issueRoster(pin, admin, roster, [founder, switched])).rejects.toThrow('stale network');
    const reused = await proveNetworkMember(pin, b.device, 3, 'storage-only', b.keys.publicKey);
    await expect(issueRoster(pin, admin, roster, [founder, reused])).rejects.toThrow('stale discovery');
    for (const point of [admin.publicKey, c.id, b.keys.publicKey]) {
        const duplicate = await proveNetworkMember(pin, c.device, 2, 'member', point);
        await expect(issueRoster(pin, admin, initial, [founder, first, duplicate])).rejects.toThrow('reused');
    }
    const offCurve = await proveNetworkMember(pin, c.device, 2, 'member', '04' + '0'.repeat(128));
    await expect(issueRoster(pin, admin, initial, [founder, offCurve])).rejects.toThrow();
});

test('old rosters still verify without silently giving an old member a discovery key', async () => {
    const { pin, admin, b, c, first, initial, founder } = await group();
    const legacy = await proveNetworkMember(pin, c.device, 2);
    const v1 = await issueRoster(pin, admin, initial, [founder, legacy]);
    expect(v1.list.version).toBe(1);
    const restored = await verifyRoster(pin, structuredClone(v1.list), initial);
    const added = await proveNetworkMember(pin, b.device, 3, 'member', first.discoveryKey);
    const v2 = await issueRoster(pin, admin, restored, [...restored.list.members, added]);
    expect(v2.list.version).toBe(2);
    const head = await verifyRoster(pin, structuredClone(v2.list), restored);
    await expect(memberSecret(head, b.id, c.id, b.keys)).rejects.toThrow('missing discovery key');
    const cleared = await issueRoster(pin, admin, head, [founder]);
    expect(cleared.list.version).toBe(2);
});

test('the largest supported signed list fits the admission frame', async () => {
    const admin = await signer();
    const pin = { adminKey: admin.publicKey, networkId: nonce() };
    const founder = await proveNetworkMember(pin, admin, 1);
    const peers = await Promise.all(Array.from({ length: maxMembers - 1 }, async () => {
        const { device, keys } = await guest();
        return proveNetworkMember(pin, device, 1, 'storage-only', keys.publicKey);
    }));
    const head = await issueRoster(pin, admin, undefined, [founder, ...peers]);
    const max = Number.MAX_SAFE_INTEGER;
    const full = { ...head.list, epoch: max, previousDigest: nonce(),
        members: head.list.members.map(m => m.deviceId === admin.publicKey ? m : { ...m, joined: max }) };
    expect(new TextEncoder().encode(JSON.stringify(full)).length).toBeLessThanOrEqual(maxRosterBytes);
});
