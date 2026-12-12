import { validateThemePack, validateThemePair, type ThemePack, type ThemePair } from '../../extension-contract/src/theme-pack.js';

export type { ThemeColors, ThemePack, ThemePair } from '../../extension-contract/src/theme-pack.js';

export function defineExtension(pack: ThemePack): ThemePack {
    return validateThemePack(pack);
}

export function themePair(pair: Omit<ThemePair, 'kind'>): ThemePair {
    return validateThemePair({ ...pair, kind: 'theme.pair' });
}

export function serializeExtension(pack: ThemePack): string {
    return JSON.stringify(validateThemePack(pack), null, 2) + '\n';
}
