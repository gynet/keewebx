import { expect, test } from 'bun:test';
import { encode, hash, identity, verify } from '@keewebx/crypto';
import { route } from '@keewebx/p2p/pairing';
import { offerId } from '@keewebx/sync/catalog';

test('existing non-exportable Web Crypto keys keep their public identity and signatures', async () => {
    const keys = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']
    );
    const previous = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('hex');
    const message = new TextEncoder().encode('["kwx/pair/1","hello","test"]');
    const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, message);
    const device = await identity(keys);
    expect(device.publicKey).toBe(previous);
    expect(encode('hello', 'test')).toEqual(message);
    await verify(device.publicKey, message, Buffer.from(signature).toString('hex'));
    const current = await device.sign(message);
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, keys.publicKey,
        Buffer.from(current, 'hex'), message)).toBe(true);
    expect(keys.privateKey.extractable).toBe(false);
});

test('stored pair secrets still address the same offer, grant and authenticated session', async () => {
    // Frozen wire vectors, independent of the implementations under test.
    const secret = '32'.repeat(32);
    const address = await route(secret, { relays: ['wss://example.org'], stun: [] }, 'sync');
    expect(address.room).toBe('b31462dc997d1adf2a9ecb31c9670b0dfdd253e2cdb268f850550400033e0197');
    expect(address.secret).toBe('8b83e7b208a0c5d478ff6b2c7f973e2c1c10cd6f49459c1d112bc53f2e80eb1d');
    expect(await offerId({ key: 'key', secret }, 'root'))
        .toBe('b647ad5c5772b784a2ed4d1f68618e7a17eb2b5cb599db860ab0b93822b58f9a');
    const scope = await hash(encode('vault', 'root').buffer);
    expect(await hash(encode('grant', scope, secret).buffer))
        .toBe('aad70285c345229b03e583dac004a2802d255784300d621c7e21ebf690ded1cb');
});
