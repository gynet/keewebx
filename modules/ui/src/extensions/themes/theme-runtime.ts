import { useEffect, useState } from 'preact/hooks';
import { storageKey } from 'comp/settings/storage-namespace';
import { RuntimeInfo } from 'const/runtime-info';
import type { ThemePair } from 'extension-contract/theme-pack';
import { communityPaletteTokens } from './palette-controller';
import { createThemeStore, directoryPreferencesKey, selectedTheme } from './theme-store';

const key = storageKey('communityThemes');
export const communityThemes = createThemeStore({
    getItem: name => localStorage.getItem(name),
    setItem: (name, value) => localStorage.setItem(name, value)
}, key, RuntimeInfo.version);

export function useCommunityThemes() {
    const [state, setState] = useState(communityThemes.state);
    useEffect(() => {
        const sync = () => setState(communityThemes.state());
        const unsubscribe = communityThemes.subscribe(sync);
        sync();
        return unsubscribe;
    }, []);
    return state;
}

export function useThemeStorageSync() {
    useEffect(() => {
        const sync = (event: StorageEvent) => {
            if (event.key === key || event.key === directoryPreferencesKey(key) || event.key === null) communityThemes.refresh();
        };
        window.addEventListener('storage', sync);
        return () => window.removeEventListener('storage', sync);
    }, []);
}

function useMediaMatch(query: string): boolean {
    const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
    useEffect(() => {
        const media = window.matchMedia(query);
        const refresh = () => setMatches(media.matches);
        media.addEventListener('change', refresh);
        refresh();
        return () => media.removeEventListener('change', refresh);
    }, [query]);
    return matches;
}

export function communityThemeStyle(pair: ThemePair, mode: 'light' | 'dark') {
    return { colorScheme: mode, ...Object.fromEntries(Object.entries(communityPaletteTokens(pair[mode]))
        .map(([name, color]) => [`--kx-${name}`, color])) };
}

export function useWorkspaceTheme() {
    const pair = selectedTheme(useCommunityThemes());
    const dark = useMediaMatch('(prefers-color-scheme: dark)');
    const forced = useMediaMatch('(forced-colors: active)');
    return pair && !forced ? communityThemeStyle(pair, dark ? 'dark' : 'light') : undefined;
}
