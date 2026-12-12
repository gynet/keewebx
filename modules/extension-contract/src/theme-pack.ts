import { ExtensionDataError, objectFields, parseExtensionJson } from './strict-json';
import { compareExtensionVersions, extensionApiVersion, versionString } from './versions.js';

export const themePackLimit = 128 * 1024;
export const themePackSchemaVersion = 1;
const colors = ['bg', 'text', 'muted', 'accent', 'accentText', 'error'] as const;
export type ThemeColors = Readonly<Record<typeof colors[number], string>>;
export interface ThemePair {
    readonly kind: 'theme.pair';
    readonly id: string;
    readonly name: string;
    readonly dark: ThemeColors;
    readonly light: ThemeColors;
}
export interface ThemePack {
    readonly schemaVersion: typeof themePackSchemaVersion;
    readonly apiVersion: typeof extensionApiVersion;
    readonly id: string;
    readonly version: string;
    readonly name: string;
    readonly author: string;
    readonly license: string;
    readonly minHostVersion?: string;
    readonly contributes: readonly ThemePair[];
}

const slug = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const reserved = new Set(['core', 'keewebx', 'official', 'pro']);

export function shortText(value: unknown, limit: number): string {
    if (typeof value !== 'string' || !value || value !== value.trim() || value.length > limit ||
        /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(value)) {
        throw new ExtensionDataError('schema', 'A label is empty, too long, or contains unsupported characters.');
    }
    return value;
}

export function themePackId(value: unknown): string {
    const id = shortText(value, 96);
    const parts = id.split('.');
    if (parts.length < 2 || reserved.has(parts[0]) || parts.some(part => !slug.test(part))) {
        throw new ExtensionDataError('schema', 'Use an unreserved, namespaced package ID such as author.theme.');
    }
    return id;
}

export function mixHex(a: string, b: string, amount: number): string {
    return '#' + [1, 3, 5].map(index => Math.round(parseInt(a.slice(index, index + 2), 16) * (1 - amount) +
        parseInt(b.slice(index, index + 2), 16) * amount).toString(16).padStart(2, '0')).join('');
}

function luminance(hex: string): number {
    const [red, green, blue] = [1, 3, 5].map(index => {
        const value = parseInt(hex.slice(index, index + 2), 16) / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return red * 0.2126 + green * 0.7152 + blue * 0.0722;
}

export function contrastRatio(a: string, b: string): number {
    const first = luminance(a), second = luminance(b);
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

export function themeBoundary(colors: ThemeColors): string {
    // Secondary surfaces are slightly closer to text; use the closer surface as the reference.
    const surface = mixHex(colors.bg, colors.text, 0.045);
    for (const weight of [0.5, 0.65, 0.8, 1]) {
        const boundary = mixHex(colors.bg, colors.text, weight);
        if (contrastRatio(boundary, surface) >= 3) return boundary;
    }
    return colors.text;
}

function validateColors(value: unknown, mode: 'light' | 'dark'): ThemeColors {
    const fields = objectFields(value, colors);
    const result = {} as Record<typeof colors[number], string>;
    for (const key of colors) {
        const color = fields[key];
        if (typeof color !== 'string' || color.length !== 7 || !/^#[0-9a-f]{6}$/i.test(color)) {
            throw new ExtensionDataError('schema', 'Theme colors must use six-digit hex values.');
        }
        result[key] = color.toLowerCase();
    }
    const { bg, text, muted, accent, accentText, error } = result;
    if ((mode === 'dark' && luminance(bg) >= luminance(text)) || (mode === 'light' && luminance(bg) <= luminance(text))) {
        throw new ExtensionDataError('contrast', 'Light and dark colors must use the matching text polarity.');
    }
    const surfaces = [bg, mixHex(bg, text, 0.045), mixHex(bg, accent, 0.13)];
    if (surfaces.some(surface => [text, muted, error].some(foreground => contrastRatio(surface, foreground) < 4.5)) ||
        contrastRatio(accent, accentText) < 4.5 || contrastRatio(accent, surfaces[1]) < 3) {
        throw new ExtensionDataError('contrast', 'Theme colors need stronger contrast for text and controls.');
    }
    return result;
}

export function validateThemePair(value: unknown): ThemePair {
    const fields = objectFields(value, ['kind', 'id', 'name', 'dark', 'light']);
    if (fields.kind !== 'theme.pair') throw new ExtensionDataError('schema', 'Only theme pairs are supported.');
    const id = shortText(fields.id, 40);
    if (!slug.test(id)) throw new ExtensionDataError('schema', 'Use a lowercase theme ID.');
    return { kind: 'theme.pair', id, name: shortText(fields.name, 60),
        dark: validateColors(fields.dark, 'dark'), light: validateColors(fields.light, 'light') };
}

export function isThemePackCompatible(pack: Pick<ThemePack, 'minHostVersion'>, hostVersion: string): boolean {
    versionString(hostVersion);
    return !pack.minHostVersion || compareExtensionVersions(hostVersion, pack.minHostVersion) >= 0;
}

export function validateThemePack(value: unknown, hostVersion?: string): ThemePack {
    const fields = objectFields(value,
        ['schemaVersion', 'apiVersion', 'id', 'version', 'name', 'author', 'license', 'contributes'], ['minHostVersion']);
    if (fields.schemaVersion !== themePackSchemaVersion || fields.apiVersion !== extensionApiVersion) {
        throw new ExtensionDataError('version', 'This theme requires a newer extension format.');
    }
    const minHostVersion = 'minHostVersion' in fields ? versionString(fields.minHostVersion) : undefined;
    if (hostVersion !== undefined && !isThemePackCompatible({ minHostVersion }, hostVersion)) {
        throw new ExtensionDataError('version', 'This theme requires a newer app version.');
    }
    if (!Array.isArray(fields.contributes) || !fields.contributes.length || fields.contributes.length > 16) {
        throw new ExtensionDataError('schema', 'Provide between one and sixteen theme pairs.');
    }
    const contributes = fields.contributes.map(validateThemePair);
    if (new Set(contributes.map(theme => theme.id)).size !== contributes.length) {
        throw new ExtensionDataError('schema', 'Theme IDs must be unique within a package.');
    }
    const pack = { schemaVersion: themePackSchemaVersion, apiVersion: extensionApiVersion, id: themePackId(fields.id), version: versionString(fields.version),
        name: shortText(fields.name, 60), author: shortText(fields.author, 60), license: shortText(fields.license, 80), contributes } as const;
    return minHostVersion ? { ...pack, minHostVersion } : pack;
}

export function parseThemePack(text: string, hostVersion?: string): ThemePack {
    return validateThemePack(parseExtensionJson(text, themePackLimit), hostVersion);
}
