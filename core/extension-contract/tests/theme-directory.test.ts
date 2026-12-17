import { expect, test } from 'bun:test';
import { sha256Hex, signedDirectoryBytes, verifyThemeDirectory, verifyDirectoryTheme } from '../src/theme-directory';
import { fixturePack } from './fixture';

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const now = Date.UTC(2026, 11, 11, 20);
const hour = 60 * 60 * 1000;
const encoder = new TextEncoder();

async function fixture() {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const roots = new Map([['test-root', base64url(new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey)))]]);
    const pack = fixturePack();
    const data = encoder.encode(JSON.stringify(pack));
    const entry = { id: pack.id, version: pack.version, name: pack.name, author: pack.author,
        publisher: 'sample-studio', bytes: data.length, sha256: await sha256Hex(data) };
    const body = {
        schemaVersion: 1, sequence: 7, publishedAt: now - hour, expiresAt: now + hour,
        entries: [entry], withdrawn: [] as string[]
    };
    const sign = async (overrides: Partial<typeof body> = {}) => {
        const bytes = encoder.encode(JSON.stringify({ ...body, ...overrides }));
        const signature = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, signedDirectoryBytes(bytes)));
        return { keyId: 'test-root', payload: base64url(bytes), signature: base64url(signature) };
    };
    return { roots, pack, data, entry, body, sign };
}

test('verified directory entries bind the manifest and exact package bytes', async () => {
    const { roots, data, pack, sign } = await fixture();
    const verified = await verifyThemeDirectory(JSON.stringify(await sign()), roots, undefined, now);
    expect(verified.sequence).toBe(7);
    const entry = verified.entries[0];
    expect((await verifyDirectoryTheme(data, entry, verified, '0.4.16', now)).id).toBe(pack.id);
    const altered = data.slice();
    altered[altered.length - 1] = 0x20;
    await expect(verifyDirectoryTheme(altered, entry, verified, '0.4.16', now)).rejects.toThrow('bytes do not match');
});

test('unknown roots, modified signatures and expired or rolled-back catalogs fail validation', async () => {
    const { roots, sign } = await fixture();
    const latest = await sign();
    const checkpoint = await verifyThemeDirectory(JSON.stringify(latest), roots, undefined, now);
    await expect(verifyThemeDirectory(JSON.stringify(latest), new Map(), undefined, now)).rejects.toThrow('not trusted');
    await expect(verifyThemeDirectory(JSON.stringify({ ...latest, signature: 'a'.repeat(86) }), roots, undefined, now))
        .rejects.toThrow('signature verification failed');
    await expect(verifyThemeDirectory(JSON.stringify(latest), roots, undefined, now + 2 * hour))
        .rejects.toThrow('validity period');
    for (const envelope of [await sign({ sequence: 6 }), await sign({ expiresAt: now + 2 * hour })]) {
        await expect(verifyThemeDirectory(JSON.stringify(envelope), roots, checkpoint, now)).rejects.toThrow('older than');
    }
});

test('a withdrawn digest and manifest mismatch are refused even from a trusted directory', async () => {
    const { roots, entry, data, sign } = await fixture();
    const withdrawn = await verifyThemeDirectory(JSON.stringify(await sign({ withdrawn: [entry.sha256] })), roots, undefined, now);
    await expect(verifyDirectoryTheme(data, withdrawn.entries[0], withdrawn, '0.4.16', now)).rejects.toThrow('withdrawn');
    const mismatched = await verifyThemeDirectory(JSON.stringify(await sign({ entries: [{ ...entry, version: '2.0.0' }] })), roots, undefined, now);
    await expect(verifyDirectoryTheme(data, mismatched.entries[0], mismatched, '0.4.16', now)).rejects.toThrow('manifest does not match');
});
