import { ExtensionDataError, objectFields, parseExtensionJson } from 'extension-contract/strict-json';
import { parseThemePack, themePackLimit, validateThemePack, type ThemePack, type ThemePair } from 'extension-contract/theme-pack';
import { compareExtensionVersions } from 'extension-contract/versions';

export interface ThemeSelection {
    readonly packId: string;
    readonly pairId: string;
}

export interface ThemePreferences {
    readonly schemaVersion: 1;
    readonly paused: boolean;
    readonly selection: ThemeSelection | null;
    readonly packs: readonly ThemePack[];
}

export class ThemeSettingsError extends Error {
    constructor(readonly code: 'persist' | 'missing' | 'limit' | 'different-author' | 'old-version' | 'same-version') {
        super(code);
        this.name = 'ThemeSettingsError';
    }
}

const maxLocalPacks = 24;
const preferencesLimit = 512 * 1024;
const initial: ThemePreferences = { schemaVersion: 1, paused: false, selection: null, packs: [] };

function findPair(state: ThemePreferences, selection: ThemeSelection): ThemePair | undefined {
    return state.packs.find(pack => pack.id === selection.packId)?.contributes.find(pair => pair.id === selection.pairId);
}

export function selectedTheme(state: ThemePreferences): ThemePair | undefined {
    return !state.paused && state.selection ? findPair(state, state.selection) : undefined;
}

export function readThemePreferences(raw: string | null, hostVersion: string): ThemePreferences {
    if (raw === null) return initial;
    try {
        const fields = objectFields(parseExtensionJson(raw, preferencesLimit), ['schemaVersion', 'paused', 'selection', 'packs']);
        if (fields.schemaVersion !== 1 || typeof fields.paused !== 'boolean') return initial;
        if (!Array.isArray(fields.packs) || fields.packs.length > maxLocalPacks) return initial;
        const packs: ThemePack[] = [];
        const ids = new Set<string>(), duplicates = new Set<string>();
        for (const value of fields.packs) {
            try {
                const pack = validateThemePack(value, hostVersion);
                if (ids.has(pack.id)) duplicates.add(pack.id);
                ids.add(pack.id);
                packs.push(pack);
            } catch {
                // A damaged or incompatible pack should not affect other installed themes.
            }
        }
        let selection: ThemeSelection | null = null;
        if (fields.selection) {
            const { packId, pairId } = objectFields(fields.selection, ['packId', 'pairId']);
            if (typeof packId === 'string' && typeof pairId === 'string') selection = { packId, pairId };
        }
        return {
            schemaVersion: 1, paused: fields.paused, selection,
            packs: packs.filter(pack => !duplicates.has(pack.id))
        };
    } catch {
        return initial;
    }
}

export function createThemeStore(storage: Pick<Storage, 'getItem' | 'setItem'>, key: string, hostVersion: string) {
    const load = () => {
        try {
            return readThemePreferences(storage.getItem(key), hostVersion);
        } catch {
            return initial;
        }
    };
    let current = load();
    const listeners = new Set<() => void>();
    const publish = (value: ThemePreferences) => {
        current = value;
        for (const listener of listeners) listener();
    };
    const update = (mutate: (before: ThemePreferences) => ThemePreferences) => {
        const latest = load();
        const next = mutate(latest);
        const serialized = JSON.stringify(next);
        if (new TextEncoder().encode(serialized).length > preferencesLimit) throw new ThemeSettingsError('limit');
        try {
            storage.setItem(key, serialized);
        } catch {
            throw new ThemeSettingsError('persist');
        }
        publish(next);
    };

    return {
        state: () => current,
        refresh: () => publish(load()),
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        install(pack: ThemePack, applyPair?: string) {
            const normalized = validateThemePack(pack, hostVersion);
            update(before => {
                const previous = before.packs.find(item => item.id === normalized.id);
                if (previous) {
                    if (previous.author !== normalized.author) throw new ThemeSettingsError('different-author');
                    const version = compareExtensionVersions(normalized.version, previous.version);
                    if (version < 0) throw new ThemeSettingsError('old-version');
                    if (!version && JSON.stringify(previous) !== JSON.stringify(normalized)) {
                        throw new ThemeSettingsError('same-version');
                    }
                } else if (before.packs.length >= maxLocalPacks) {
                    throw new ThemeSettingsError('limit');
                }
                if (applyPair && !normalized.contributes.some(pair => pair.id === applyPair)) throw new ThemeSettingsError('missing');
                const packs = previous ? before.packs.map(item => item.id === normalized.id ? normalized : item) : [...before.packs, normalized];
                const selection = applyPair ? { packId: normalized.id, pairId: applyPair } : before.selection;
                const next = { ...before, packs, selection };
                return selection && !findPair(next, selection) ? { ...next, selection: null } : next;
            });
        },
        select(selection: ThemeSelection | null) {
            update(before => {
                if (selection && !findPair(before, selection)) throw new ThemeSettingsError('missing');
                return { ...before, selection };
            });
        },
        pause(paused: boolean) {
            update(before => ({ ...before, paused }));
        },
        remove(id: string) {
            update(before => ({ ...before, packs: before.packs.filter(pack => pack.id !== id),
                selection: before.selection?.packId === id ? null : before.selection }));
        }
    };
}

export async function readThemeFile(file: File, hostVersion: string): Promise<ThemePack> {
    if (file.size > themePackLimit) throw new ExtensionDataError('size', 'The file exceeds the size limit.');
    let text: string;
    try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    } catch {
        throw new ExtensionDataError('json', 'The file could not be read as UTF-8.');
    }
    return parseThemePack(text, hostVersion);
}
