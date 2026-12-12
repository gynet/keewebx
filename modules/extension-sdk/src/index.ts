import manifest from '../package.json';
import { validateThemePack, validateThemePair, type ThemePack, type ThemePair } from '../../extension-contract/src/theme-pack.js';

export const sdkVersion: string = manifest.version;
export { extensionApiVersion } from '../../extension-contract/src/versions.js';
export { themePackSchemaVersion } from '../../extension-contract/src/theme-pack.js';
export type { ThemeColors, ThemePack, ThemePair } from '../../extension-contract/src/theme-pack.js';

export function defineExtension(pack: ThemePack, hostVersion?: string): ThemePack {
    return validateThemePack(pack, hostVersion);
}

export function themePair(pair: Omit<ThemePair, 'kind'>): ThemePair {
    return validateThemePair({ ...pair, kind: 'theme.pair' });
}

export function serializeExtension(pack: ThemePack, hostVersion?: string): string {
    return JSON.stringify(validateThemePack(pack, hostVersion), null, 2) + '\n';
}
