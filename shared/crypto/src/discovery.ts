import { check, decode, hex } from './bytes';

// The signing identity authenticates this public key. Never reuse its private
// key for agreement. Each new network admission gets a separate key pair.
const curve = { name: 'ECDH', namedCurve: 'P-256' };

export interface DiscoveryKeys {
    readonly publicKey: string;
    readonly privateKey: CryptoKey;
}

function peerKey(value: string) {
    check(typeof value === 'string' && value.startsWith('04'), 'discovery encoding');
    return crypto.subtle.importKey('raw', decode(value, 65), curve, false, []);
}

export async function checkDiscoveryPoint(value: string) {
    await peerKey(value);
}

function generate() {
    return crypto.subtle.generateKey(curve, false, ['deriveBits']);
}

export async function generateDiscoveryKeys(): Promise<DiscoveryKeys> {
    const { publicKey, privateKey } = await generate();
    return Object.freeze({ publicKey: hex(await crypto.subtle.exportKey('raw', publicKey)), privateKey });
}

function agree(privateKey: CryptoKey, peer: CryptoKey) {
    check(privateKey?.type === 'private' && !privateKey.extractable &&
        privateKey.algorithm.name === curve.name, 'discovery key protection');
    return crypto.subtle.deriveBits({ name: curve.name, public: peer }, privateKey, 256);
}

/** Check that IndexedDB preserved the actual private key, not just its label.
 * Test agreement with a disposable peer without exporting either private key.
 */
export async function checkDiscoveryKeys({ publicKey, privateKey }: DiscoveryKeys) {
    const probe = await generate();
    const expected = new Uint8Array(await agree(probe.privateKey, await peerKey(publicKey)));
    try {
        const actual = new Uint8Array(await agree(privateKey, probe.publicKey));
        try {
            check(expected.every((byte, index) => byte === actual[index]), 'discovery key mismatch');
        } finally { actual.fill(0); }
    } finally { expected.fill(0); }
}

/** RFC 5869. Only the domain-separated rendezvous output leaves this module. */
export async function deriveDiscoverySecret(local: CryptoKey, peer: string, network: string,
    context: Uint8Array<ArrayBuffer>) {
    const salt = decode(network, 32);
    const shared = new Uint8Array(await agree(local, await peerKey(peer)));
    try {
        const key = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits']);
        return hex(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: context }, key, 256));
    } finally { shared.fill(0); }
}
