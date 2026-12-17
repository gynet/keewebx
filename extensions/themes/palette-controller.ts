import { coreThemeExtensions, createPaletteCatalog } from './palettes';
import { contrastRatio, mixHex, themeBoundary, type ThemeColors } from 'extension-contract/theme-pack';

export const { palettes, pairs: palettePairs } = createPaletteCatalog(coreThemeExtensions);
export type PaletteId = keyof typeof palettes;
export type PalettePair = keyof typeof palettePairs;
export type PaletteChoice = PaletteId | 'system';
const own = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);
export const paletteChoice = (value: string | null): PaletteChoice => value && own(palettes, value) ? value as PaletteId : 'system';
export const palettePair = (value: string | null): PalettePair => value && own(palettePairs, value) ? value as PalettePair : 'default';
function colorsToTokens({ bg, text, muted, accent, accentText, error }: ThemeColors, highContrast = false) {
    return { bg, text, muted, acc: accent, 'acc-text': accentText, error,
        side: mixHex(bg, text, 0.025), sub: mixHex(bg, text, 0.045), line: mixHex(bg, text, highContrast ? 0.5 : 0.18),
        sel: mixHex(bg, accent, highContrast ? 0.08 : 0.13), ok: accent, warn: text };
}

export function paletteTokens(id: PaletteId): Record<string, string> {
    const [bg, text, muted, accent, accentText, error] = palettes[id].colors;
    return colorsToTokens({ bg, text, muted, accent, accentText, error }, palettes[id].highContrast);
}

export function communityPaletteTokens(colors: ThemeColors) {
    const tokens = colorsToTokens(colors);
    const link = [tokens.bg, tokens.side, tokens.sub, tokens.sel]
        .every(background => contrastRatio(tokens.acc, background) >= 4.5) ? tokens.acc : tokens.text;
    return { ...tokens, link, line: themeBoundary(colors) };
}

function readClassicPalette(raw: string | null): { choice: PaletteChoice; pair?: PalettePair } | undefined {
    if (!raw) return;
    try {
        const settings = JSON.parse(raw);
        const id = paletteChoice(settings?.theme === 'macdark' ? 'dark' : settings?.theme === 'wh' ? 'light' : settings?.theme);
        if (id === 'system') return;
        if (settings.autoSwitchTheme === true) {
            const pair = (Object.keys(palettePairs) as PalettePair[]).find(name =>
                palettePairs[name].dark === id || palettePairs[name].light === id);
            if (pair) return { choice: 'system', pair };
        }
        return { choice: id };
    } catch {
        // Invalid old settings leave the current defaults available.
    }
}

export function createPaletteController(key: string, pairKey: string, classicSettingsKey: string) {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const read = (name: string) => { try { return localStorage.getItem(name); } catch { return null; } };
    const persist = (name: string, value: string) => { try { localStorage.setItem(name, value); } catch { /* Session preference remains usable. */ } };
    const savedChoice = read(key);
    const savedPair = read(pairKey);
    const migrated = savedChoice === null ? readClassicPalette(read(classicSettingsKey)) : undefined;
    let choice = migrated?.choice ?? paletteChoice(savedChoice);
    let pair = palettePair(savedPair ?? migrated?.pair ?? null);
    if (migrated) {
        if (savedPair === null && migrated.pair) persist(pairKey, pair);
        persist(key, choice);
    }
    const listeners = new Set<() => void>();
    const state = () => {
        const id = choice === 'system' ? palettePairs[pair][media.matches ? 'dark' : 'light'] : choice;
        return { choice, pair, palette: id, resolved: palettes[id].mode };
    };
    const apply = () => {
        const current = state();
        document.documentElement.dataset.kxTheme = current.resolved;
        document.documentElement.dataset.kxPalette = current.palette;
        const rootStyle = document.documentElement.style;
        rootStyle.setProperty('--kx-core-scheme', current.resolved);
        for (const [name, color] of Object.entries(paletteTokens(current.palette))) {
            rootStyle.setProperty(`--kx-${name}`, color);
            rootStyle.setProperty(`--kx-core-${name}`, color);
        }
        for (const listener of listeners) listener();
    };
    const set = (value: PaletteChoice) => { choice = paletteChoice(value); persist(key, choice); apply(); };
    apply();
    media.addEventListener('change', () => { if (choice === 'system') apply(); });
    window.addEventListener('storage', event => {
        if (event.key === key || event.key === pairKey || event.key === null) { choice = paletteChoice(read(key)); pair = palettePair(read(pairKey)); apply(); }
    });
    return { state, set,
        setPair(value: PalettePair) { pair = palettePair(value); persist(pairKey, pair); apply(); },
        toggle() {
            const current = state();
            const active = Object.values(palettePairs).find(value => value.dark === current.palette || value.light === current.palette)!;
            set(active[current.resolved === 'dark' ? 'light' : 'dark']);
        },
        subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
    };
}
