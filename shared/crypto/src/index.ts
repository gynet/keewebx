export function check(value: unknown, message: string): asserts value {
    if (!value) throw Error(message);
}
export const isDigest = (value: unknown): value is string =>
    typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
export const nonce = () => hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
export const hash = async (data: ArrayBuffer) => hex(await crypto.subtle.digest('SHA-256', data));
export const encode = (...parts: unknown[]) => new TextEncoder().encode(JSON.stringify(['kwx/pair/1', ...parts]));
function decode(value: string, length: number) {
    check(value.length === length * 2 && /^[0-9a-f]+$/.test(value), 'encoding');
    return Uint8Array.from(value.match(/../g)!, pair => parseInt(pair, 16));
}
const curve = { name: 'ECDSA', namedCurve: 'P-256' };
const signing = { name: 'ECDSA', hash: 'SHA-256' };
export interface Identity {
    publicKey: string;
    sign(data: Uint8Array<ArrayBuffer>): Promise<string>;
}
export async function generateIdentity(): Promise<CryptoKeyPair> {
    return crypto.subtle.generateKey(curve, false, ['sign', 'verify']);
}
export async function identity(keys: CryptoKeyPair): Promise<Identity> {
    check(!keys.privateKey.extractable, 'key protection');
    return {
        publicKey: hex(await crypto.subtle.exportKey('raw', keys.publicKey)),
        async sign(data) { return hex(await crypto.subtle.sign(signing, keys.privateKey, data)); }
    };
}
export async function verify(peer: string, data: Uint8Array<ArrayBuffer>, signature: string) {
    const key = await crypto.subtle.importKey('raw', decode(peer, 65), curve, false, ['verify']);
    check(await crypto.subtle.verify(signing, key, decode(signature, 64), data), 'signature');
}
