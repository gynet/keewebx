import { ExtensionDataError, objectFields, parseExtensionJson } from './strict-json';
import { parseThemePack, shortText, themePackId, themePackLimit, type ThemePack } from './theme-pack';
import { versionString } from './versions';

export const themeDirectoryLimit = 256 * 1024;
export const themeDirectoryContext = 'KeeWebX theme directory v1\n';
const day = 24 * 60 * 60 * 1000;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export interface ThemeDirectoryEntry {
    readonly id: string;
    readonly version: string;
    readonly name: string;
    readonly author: string;
    readonly publisher: string;
    readonly sha256: string;
    readonly bytes: number;
    readonly minHostVersion?: string;
}

export interface DirectoryCheckpoint {
    readonly sequence: number;
    readonly digest: string;
}

export interface VerifiedThemeDirectory extends DirectoryCheckpoint {
    readonly expiresAt: number;
    readonly entries: readonly ThemeDirectoryEntry[];
    readonly withdrawn: readonly string[];
}

export class ThemeDirectoryError extends Error {
    constructor(readonly code: 'signature' | 'expired' | 'rollback' | 'integrity' | 'withdrawn', message: string) {
        super(message);
        this.name = 'ThemeDirectoryError';
    }
}

function decodeBase64Url(value: unknown, maxLength: number): Uint8Array<ArrayBuffer> {
    if (typeof value !== 'string' || value.length > maxLength || value.length % 4 === 1 ||
        !/^[A-Za-z0-9_-]+$/.test(value) || /[\r\n]/.test(value)) {
        throw new ThemeDirectoryError('signature', 'Invalid signature encoding.');
    }
    const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

export function signedDirectoryBytes(payload: Uint8Array): Uint8Array<ArrayBuffer> {
    const domain = new TextEncoder().encode(themeDirectoryContext);
    const bytes = new Uint8Array(domain.byteLength + payload.byteLength);
    bytes.set(domain);
    bytes.set(payload, domain.byteLength);
    return bytes;
}

export async function sha256Hex(bytes: BufferSource): Promise<string> {
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
        byte => byte.toString(16).padStart(2, '0')).join('');
}

function digestString(value: unknown): string {
    if (typeof value !== 'string' || value.length !== 64 || !/^[a-f0-9]+$/.test(value)) {
        throw new ExtensionDataError('schema', 'Expected a SHA-256 digest.');
    }
    return value;
}

function positiveInteger(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
        throw new ExtensionDataError('schema', 'Expected a positive integer within range.');
    }
    return value;
}

export function validateDirectoryEntry(value: unknown): ThemeDirectoryEntry {
    const entry = objectFields(value, ['id', 'version', 'name', 'author', 'publisher', 'sha256', 'bytes'], ['minHostVersion']);
    const result = {
        id: themePackId(entry.id), version: versionString(entry.version), name: shortText(entry.name, 60),
        author: shortText(entry.author, 60), publisher: shortText(entry.publisher, 80), sha256: digestString(entry.sha256),
        bytes: positiveInteger(entry.bytes, themePackLimit)
    };
    return 'minHostVersion' in entry ? { ...result, minHostVersion: versionString(entry.minHostVersion) } : result;
}

/** The trust roots come from the app build. The envelope supplies only a root ID. */
export async function verifyThemeDirectory(text: string, roots: ReadonlyMap<string, string>,
    checkpoint?: DirectoryCheckpoint, now = Date.now()): Promise<VerifiedThemeDirectory> {
    const envelope = objectFields(parseExtensionJson(text, themeDirectoryLimit), ['keyId', 'payload', 'signature']);
    const keyId = shortText(envelope.keyId, 80);
    const spki = roots.get(keyId);
    if (!spki) throw new ThemeDirectoryError('signature', 'The catalog signing identity is not trusted.');
    const payload = decodeBase64Url(envelope.payload, themeDirectoryLimit);
    const signature = decodeBase64Url(envelope.signature, 86);
    let valid = false;
    try {
        const key = await crypto.subtle.importKey('spki', decodeBase64Url(spki, 250),
            { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
        valid = signature.length === 64 && await crypto.subtle.verify(
            { name: 'ECDSA', hash: 'SHA-256' }, key, signature, signedDirectoryBytes(payload));
    } catch {
        // Unsupported or malformed cryptographic inputs are rejected with the same status.
    }
    if (!valid) throw new ThemeDirectoryError('signature', 'Catalog signature verification failed.');

    const directory = objectFields(parseExtensionJson(utf8.decode(payload), themeDirectoryLimit),
        ['schemaVersion', 'sequence', 'publishedAt', 'expiresAt', 'entries', 'withdrawn']);
    if (directory.schemaVersion !== 1) throw new ExtensionDataError('version', 'This directory needs a newer app.');
    const sequence = positiveInteger(directory.sequence);
    const publishedAt = positiveInteger(directory.publishedAt), expiresAt = positiveInteger(directory.expiresAt);
    if (expiresAt <= now || publishedAt > now + 10 * 60 * 1000 || expiresAt <= publishedAt || expiresAt - publishedAt > 30 * day) {
        throw new ThemeDirectoryError('expired', 'The directory is outside its validity period.');
    }
    const digest = await sha256Hex(payload);
    if (checkpoint && (sequence < checkpoint.sequence || sequence === checkpoint.sequence && digest !== checkpoint.digest)) {
        throw new ThemeDirectoryError('rollback', 'The directory is older than the newest verified catalog.');
    }
    if (!Array.isArray(directory.entries) || directory.entries.length > 250 ||
        !Array.isArray(directory.withdrawn) || directory.withdrawn.length > 500) {
        throw new ExtensionDataError('schema', 'The directory exceeds the entry limit.');
    }
    const entries = directory.entries.map(validateDirectoryEntry), withdrawn = directory.withdrawn.map(digestString);
    if (new Set(entries.map(entry => entry.id)).size !== entries.length ||
        new Set(withdrawn).size !== withdrawn.length) {
        throw new ExtensionDataError('schema', 'The directory contains duplicate entries.');
    }
    return { sequence, digest, expiresAt, entries, withdrawn };
}

export async function verifyDirectoryTheme(data: Uint8Array<ArrayBuffer>, entry: ThemeDirectoryEntry,
    directory: VerifiedThemeDirectory, hostVersion?: string, now = Date.now()): Promise<ThemePack> {
    if (directory.expiresAt <= now) throw new ThemeDirectoryError('expired', 'Refresh the directory to install a theme.');
    if (directory.withdrawn.includes(entry.sha256)) throw new ThemeDirectoryError('withdrawn', 'The theme was withdrawn.');
    if (!directory.entries.includes(entry) || data.length !== entry.bytes || await sha256Hex(data) !== entry.sha256) {
        throw new ThemeDirectoryError('integrity', 'The theme bytes do not match the verified directory.');
    }
    const pack = parseThemePack(utf8.decode(data), hostVersion);
    if (pack.id !== entry.id || pack.version !== entry.version || pack.name !== entry.name || pack.author !== entry.author ||
        pack.minHostVersion !== entry.minHostVersion) {
        throw new ThemeDirectoryError('integrity', 'The theme manifest does not match the verified directory.');
    }
    return pack;
}
