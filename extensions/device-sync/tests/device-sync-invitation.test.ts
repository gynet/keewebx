import { test, expect } from 'bun:test';
import { parseInvitation } from '@keewebx/p2p/pairing';
import { nonce } from '@keewebx/crypto';
import { detailRegion, scanRegions } from '@keewebx/p2p/qr';
import { readInvitation } from '../invitation';

test('read the QR from the whole image and then the original pixels near the center', () => {
    expect(scanRegions(3024, 4032)).toEqual([
        { x: 0, y: 0, width: 3024, height: 4032, outputWidth: 1200, outputHeight: 1600 },
        { x: 1032, y: 1536, width: 960, height: 960, outputWidth: 960, outputHeight: 960 }
    ]);
    expect(scanRegions(4032, 3024)[1]).toMatchObject({ x: 1536, y: 1032 });
    expect(scanRegions(305, 305)).toHaveLength(1);
    expect(scanRegions(8064, 6048).every(r => r.outputWidth * r.outputHeight <= 1600 ** 2)).toBe(true);
});

test('reject invalid, expired or future invitations before starting discovery', async () => {
    const now = Date.now(), secret = nonce(), tag = nonce();
    const value = (expiry: number, key = secret) => JSON.stringify(['kwx2', expiry, key, tag]);
    expect(() => parseInvitation(value(now - 1))).toThrow('expired');
    expect(() => parseInvitation(value(now + 660000))).toThrow('expired');
    expect(() => parseInvitation(value(now + 30000, 'wrong'))).toThrow('invitation');
    expect(() => parseInvitation('https://example.org/')).toThrow();
    expect(parseInvitation(value(now + 599000)).secret).toBe(secret);
    const text = value(now + 60000);
    expect(await readInvitation(new File([text], 'invite.kwx-pair'), () => true)).toBe(text);
    expect(parseInvitation(text)).toMatchObject({ secret, issuer: tag });
});

test('detail retry finds an off-center pattern, clamps to the photo and skips blank images', () => {
    const data = new Uint8ClampedArray(288 * 288 * 4);
    const preview = { data, width: 288, height: 288 } as ImageData;
    expect(detailRegion(preview, 2880, 2880)).toBeUndefined();
    for (let row = 0; row < 48; row++) {
        for (let x = 240; x < 288; x++) {
            if ((row + x) % 2) data[4 * (row * 288 + x) + 1] = 255;
        }
    }
    expect(detailRegion(preview, 2880, 2880)).toMatchObject({ x: 1920, y: 0, width: 960, height: 960 });
});

test('network invitations cannot promote a legacy pair or bypass the ten minute expiry', async () => {
    const { parseNetworkInvitation } = await import('../network/pair');
    const commitment = nonce();
    const expiry = Date.now() + 599000;
    const legacy = (deadline: number) => JSON.stringify(['kwx2', deadline, nonce(), nonce()]);
    const bare = legacy(expiry);
    const text = 'kwxn2.' + commitment + '.' + bare;
    expect(() => parseNetworkInvitation('kwxn1.' + commitment + '.' + bare)).toThrow('network invitation');
    expect(() => parseNetworkInvitation(bare)).toThrow('network invitation');
    expect(() => parseInvitation(text)).toThrow();
    expect(() => parseNetworkInvitation('kwxn2.' + commitment + '.' + legacy(Date.now() - 1))).toThrow('expired');
    expect(() => parseNetworkInvitation('kwxn2.' + commitment + '.' + legacy(expiry + 50000))).toThrow('expired');
    expect(() => parseNetworkInvitation(text + ' '.repeat(256))).toThrow('network invitation');
    expect(() => parseNetworkInvitation(text.replace(commitment, 'x'.repeat(64)))).toThrow('commitment');
    const file = new File([text], 'invite.kwx-pair');
    expect(file.size).toBeLessThanOrEqual(256);
    expect(parseNetworkInvitation(await readInvitation(file, () => true))).toEqual({ commitment, expiry, invitation: bare });
});
