import { RuntimeInfo } from 'const/runtime-info';
import {
    themeDirectoryLimit, verifyDirectoryTheme, verifyThemeDirectory, type DirectoryCheckpoint,
    type ThemeDirectoryEntry, type VerifiedThemeDirectory
} from 'extension-contract/theme-directory';
import { ExtensionDataError } from 'extension-contract/strict-json';

declare const __KW_THEME_DIRECTORY_KEYS__: Record<string, string>;

const roots = new Map(Object.entries(typeof __KW_THEME_DIRECTORY_KEYS__ === 'undefined' ? {} : __KW_THEME_DIRECTORY_KEYS__));
const directoryPath = '/extensions/catalog.json';

export function themeDirectoryAvailable(): boolean {
    return roots.size > 0 && window.isSecureContext && (location.protocol === 'https:' || location.protocol === 'http:');
}

async function readBounded(path: string, limit: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    if (!themeDirectoryAvailable()) throw new Error('Theme directory unavailable');
    const response = await fetch(new URL(path, location.origin), {
        signal, redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store'
    });
    if (!response.ok || !response.body) throw new Error('Could not load the theme directory');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            length += value.byteLength;
            if (length > limit) throw new ExtensionDataError('size', 'Catalog download exceeds its declared size.');
            chunks.push(value);
        }
    } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
    const output = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return output;
}

export async function openThemeDirectory(checkpoint: DirectoryCheckpoint | undefined, signal: AbortSignal) {
    const encoded = await readBounded(directoryPath, themeDirectoryLimit, signal);
    const envelope = new TextDecoder('utf-8', { fatal: true }).decode(encoded);
    return verifyThemeDirectory(envelope, roots, checkpoint);
}

export async function downloadDirectoryTheme(entry: ThemeDirectoryEntry, directory: VerifiedThemeDirectory, signal: AbortSignal) {
    if (!/^[a-f0-9]{64}$/.test(entry.sha256)) throw new ExtensionDataError('schema', 'Invalid theme digest.');
    const data = await readBounded('/extensions/packages/' + entry.sha256 + '.kwx.json', entry.bytes, signal);
    return verifyDirectoryTheme(data, entry, directory, RuntimeInfo.version);
}
