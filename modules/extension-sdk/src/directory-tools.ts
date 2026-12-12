import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { signedDirectoryBytes, themeDirectoryLimit, verifyThemeDirectory } from '../../extension-contract/src/theme-directory';
import { parseThemePack, shortText, themePackLimit } from '../../extension-contract/src/theme-pack';

async function readLimited(path: string, limit: number) {
    if ((await stat(path)).size > limit) throw new Error('The input exceeds the size limit.');
    const bytes = await readFile(path);
    if (bytes.length > limit) throw new Error('The input exceeds the size limit.');
    return bytes;
}

export async function directoryEntry(path: string, publisher: string) {
    const bytes = await readLimited(path, themePackLimit);
    const { id, version, author, name, minHostVersion } = parseThemePack(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return {
        id, version, author, name, publisher: shortText(publisher, 80),
        sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.byteLength, minHostVersion
    };
}

export async function signDirectory(path: string, keyPath: string, output: string) {
    const payload = await readLimited(path, themeDirectoryLimit);
    const privateKey = createPrivateKey(await readLimited(keyPath, 16 * 1024));
    if (privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
        throw new Error('Use a P-256 private key to sign the directory.');
    }
    const key = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
    const spki = key.toString('base64url');
    const keyId = createHash('sha256').update(key).digest('hex').slice(0, 24);
    const signature = sign('sha256', signedDirectoryBytes(payload), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    const envelope = JSON.stringify({ keyId, payload: payload.toString('base64url'), signature: signature.toString('base64url') });
    await verifyThemeDirectory(envelope, new Map([[keyId, spki]]));
    await writeFile(output, envelope + '\n', { flag: 'wx' });
    return { [keyId]: spki };
}
