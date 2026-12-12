import { ExtensionDataError } from './strict-json';

export const extensionApiVersion = 1;

const semver = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+([\da-z-]+(?:\.[\da-z-]+)*))?$/i;

function versionParts(value: unknown) {
    const match = typeof value === 'string' && value.length <= 64 ? semver.exec(value) : null;
    const prerelease = match?.[4]?.split('.') ?? [];
    if (!match || match[0] !== value || prerelease.some(part => /^0\d+$/.test(part))) {
        throw new ExtensionDataError('version', 'Expected a semantic version.');
    }
    return { release: match.slice(1, 4).map(Number), prerelease };
}

export function versionString(value: unknown): string {
    versionParts(value);
    return value as string;
}

export function compareExtensionVersions(left: string, right: string): number {
    const a = versionParts(left), b = versionParts(right);
    for (let index = 0; index < a.release.length; index++) {
        const diff = a.release[index] - b.release[index];
        if (diff) return Math.sign(diff);
    }
    if (!a.prerelease.length || !b.prerelease.length) {
        return Math.sign(Number(!a.prerelease.length) - Number(!b.prerelease.length));
    }
    for (const [index, part] of a.prerelease.entries()) {
        const other = b.prerelease[index];
        if (part === other) continue;
        if (other === undefined) return 1;
        const numeric = /^\d+$/.test(part), otherNumeric = /^\d+$/.test(other);
        if (numeric !== otherNumeric) return numeric ? -1 : 1;
        if (numeric && part.length !== other.length) return Math.sign(part.length - other.length);
        return part < other ? -1 : 1;
    }
    return Math.sign(a.prerelease.length - b.prerelease.length);
}
