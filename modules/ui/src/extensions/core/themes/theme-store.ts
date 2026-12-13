import { ExtensionDataError, objectFields, parseExtensionJson } from 'extension-contract/strict-json';
import {
    isThemePackCompatible, parseThemePack, themePackLimit, validateThemePack, type ThemePack, type ThemePair
} from 'extension-contract/theme-pack';
import { compareExtensionVersions } from 'extension-contract/versions';
import {
    ThemeDirectoryError, validateDirectoryEntry, type DirectoryCheckpoint, type ThemeDirectoryEntry, type VerifiedThemeDirectory
} from 'extension-contract/theme-directory';

interface DirectoryTheme {
    readonly pack: ThemePack;
    readonly entry: ThemeDirectoryEntry;
}

interface DirectoryPreferences {
    readonly checkpoint: DirectoryCheckpoint | null;
    readonly packs: readonly DirectoryTheme[];
    readonly withdrawn: readonly string[];
}

export interface ThemeSelection {
    readonly packId: string;
    readonly pairId: string;
}

export interface ThemePreferences {
    readonly schemaVersion: 1;
    readonly paused: boolean;
    readonly selection: ThemeSelection | null;
    readonly packs: readonly ThemePack[];
    readonly directory: DirectoryPreferences;
}

export class ThemeSettingsError extends Error {
    constructor(readonly code: 'persist' | 'missing' | 'limit' | 'different-author' | 'old-version' | 'same-version' | 'incompatible') {
        super(code);
        this.name = 'ThemeSettingsError';
    }
}

const maxLocalPacks = 24;
const preferencesLimit = 512 * 1024;
const emptyDirectory: DirectoryPreferences = { checkpoint: null, packs: [], withdrawn: [] };
const initial: ThemePreferences = { schemaVersion: 1, paused: false, selection: null, packs: [], directory: emptyDirectory };
export const directoryThemeKey = (id: string) => 'catalog:' + id;
export const directoryPreferencesKey = (key: string) => key + '.directory';

export function installedThemes(state: ThemePreferences) {
    return [
        ...state.packs.map(pack => ({ key: pack.id, pack, withdrawn: false, entry: undefined })),
        ...state.directory.packs.map(({ pack, entry }) => ({
            key: directoryThemeKey(pack.id), pack, entry, withdrawn: state.directory.withdrawn.includes(entry.sha256)
        }))
    ];
}

function findPalette(state: ThemePreferences, selection: ThemeSelection) {
    const pack = installedThemes(state).find(item => item.key === selection.packId && !item.withdrawn)?.pack;
    const pair = pack?.contributes.find(pair => pair.id === selection.pairId);
    return pack && pair ? { pack, pair } : undefined;
}

export function selectedTheme(state: ThemePreferences, hostVersion: string): ThemePair | undefined {
    const palette = !state.paused && state.selection ? findPalette(state, state.selection) : undefined;
    return palette && isThemePackCompatible(palette.pack, hostVersion) ? palette.pair : undefined;
}

export function readThemePreferences(raw: string | null): ThemePreferences {
    if (raw === null) return initial;
    try {
        const fields = objectFields(parseExtensionJson(raw, preferencesLimit), ['schemaVersion', 'paused', 'selection', 'packs'], ['directory']);
        if (fields.schemaVersion !== 1 || typeof fields.paused !== 'boolean') return initial;
        if (!Array.isArray(fields.packs) || fields.packs.length > maxLocalPacks) return initial;
        const packs: ThemePack[] = [];
        const ids = new Set<string>(), duplicates = new Set<string>();
        for (const value of fields.packs) {
            try {
                // Preserve valid packs across a rollback to a host below their minimum version.
                const pack = validateThemePack(value);
                if (ids.has(pack.id)) duplicates.add(pack.id);
                ids.add(pack.id);
                packs.push(pack);
            } catch {
                // A damaged or unsupported pack should not affect other installed themes.
            }
        }
        let selection: ThemeSelection | null = null;
        if (fields.selection) {
            const { packId, pairId } = objectFields(fields.selection, ['packId', 'pairId']);
            if (typeof packId === 'string' && typeof pairId === 'string') selection = { packId, pairId };
        }
        return {
            schemaVersion: 1, paused: fields.paused, selection,
            packs: packs.filter(pack => !duplicates.has(pack.id)),
            directory: readDirectoryPreferences(fields.directory)
        };
    } catch {
        return initial;
    }
}

const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) && value.length === 64;

function readDirectoryPreferences(value: unknown): DirectoryPreferences {
    if (!value) return emptyDirectory;
    try {
        const fields = objectFields(value, ['checkpoint', 'packs', 'withdrawn']);
        if (!Array.isArray(fields.withdrawn) || !fields.withdrawn.every(digest) ||
            !Array.isArray(fields.packs) || fields.packs.length > maxLocalPacks) return emptyDirectory;
        const marker = objectFields(fields.checkpoint, ['sequence', 'digest']);
        if (!digest(marker.digest) || typeof marker.sequence !== 'number' || !Number.isSafeInteger(marker.sequence) ||
            marker.sequence < 1) return emptyDirectory;
        const packs: DirectoryTheme[] = [];
        for (const value of fields.packs) {
            try {
                const stored = objectFields(value, ['pack', 'entry']);
                const pack = validateThemePack(stored.pack), entry = validateDirectoryEntry(stored.entry);
                if (entry.id !== pack.id || entry.version !== pack.version || entry.author !== pack.author || entry.name !== pack.name ||
                    entry.minHostVersion !== pack.minHostVersion || packs.some(item => item.entry.id === entry.id)) continue;
                packs.push({ pack, entry });
            } catch { /* A damaged installed package never activates. */ }
        }
        return { checkpoint: { sequence: marker.sequence, digest: marker.digest }, packs, withdrawn: fields.withdrawn };
    } catch {
        return emptyDirectory;
    }
}

export function createThemeStore(storage: Pick<Storage, 'getItem' | 'setItem'>, key: string, hostVersion: string) {
    const catalogKey = directoryPreferencesKey(key);
    const load = () => {
        try {
            return readThemePreferences(storage.getItem(catalogKey) ?? storage.getItem(key));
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
        const { directory, ...offline } = next;
        // Preserve a usable local-only record for app versions that predate the directory.
        const serialized = JSON.stringify(directory.checkpoint ? next : offline);
        if (new TextEncoder().encode(serialized).length > preferencesLimit) throw new ThemeSettingsError('limit');
        try {
            storage.setItem(directory.checkpoint || storage.getItem(catalogKey) !== null ? catalogKey : key, serialized);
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
                } else if (installedThemes(before).length >= maxLocalPacks) {
                    throw new ThemeSettingsError('limit');
                }
                if (applyPair && !normalized.contributes.some(pair => pair.id === applyPair)) throw new ThemeSettingsError('missing');
                const packs = previous ? before.packs.map(item => item.id === normalized.id ? normalized : item) : [...before.packs, normalized];
                const selection = applyPair ? { packId: normalized.id, pairId: applyPair } : before.selection;
                const next = { ...before, packs, selection };
                return selection && !findPalette(next, selection) ? { ...next, selection: null } : next;
            });
        },
        acceptDirectory(directory: VerifiedThemeDirectory) {
            update(before => {
                const previous = before.directory.checkpoint;
                if (previous && (directory.sequence < previous.sequence ||
                    directory.sequence === previous.sequence && directory.digest !== previous.digest)) {
                    throw new ThemeDirectoryError('rollback', 'A newer directory was verified.');
                }
                return { ...before, directory: {
                    ...before.directory, checkpoint: { sequence: directory.sequence, digest: directory.digest },
                    withdrawn: [...new Set([...before.directory.withdrawn, ...directory.withdrawn])]
                } };
            });
        },
        installDirectory(pack: ThemePack, entry: ThemeDirectoryEntry, directory: VerifiedThemeDirectory, applyPair?: string) {
            const normalized = validateThemePack(pack, hostVersion);
            update(before => {
                if (directory.expiresAt <= Date.now()) throw new ThemeDirectoryError('expired', 'Refresh the directory.');
                if (before.directory.checkpoint?.digest !== directory.digest || !directory.entries.includes(entry) ||
                    normalized.id !== entry.id || normalized.version !== entry.version || normalized.name !== entry.name ||
                    normalized.author !== entry.author || normalized.minHostVersion !== entry.minHostVersion) {
                    throw new ThemeDirectoryError('integrity', 'The package selection is out of date.');
                }
                if (before.directory.withdrawn.includes(entry.sha256)) throw new ThemeDirectoryError('withdrawn', 'The package was withdrawn.');
                const previous = before.directory.packs.find(item => item.pack.id === normalized.id);
                if (previous) {
                    if (previous.entry.publisher !== entry.publisher) throw new ThemeSettingsError('different-author');
                    const version = compareExtensionVersions(normalized.version, previous.pack.version);
                    if (version < 0) throw new ThemeSettingsError('old-version');
                    if (!version && entry.sha256 !== previous.entry.sha256) throw new ThemeSettingsError('same-version');
                } else if (installedThemes(before).length >= maxLocalPacks) throw new ThemeSettingsError('limit');
                if (applyPair && !normalized.contributes.some(pair => pair.id === applyPair)) throw new ThemeSettingsError('missing');
                const item = { pack: normalized, entry };
                const packs = previous ? before.directory.packs.map(value => value === previous ? item : value) : [...before.directory.packs, item];
                const selection = applyPair ? { packId: directoryThemeKey(normalized.id), pairId: applyPair } : before.selection;
                const next = { ...before, directory: { ...before.directory, packs }, selection };
                return selection && !findPalette(next, selection) ? { ...next, selection: null } : next;
            });
        },
        select(selection: ThemeSelection | null) {
            update(before => {
                if (selection) {
                    const palette = findPalette(before, selection);
                    if (!palette) throw new ThemeSettingsError('missing');
                    if (!isThemePackCompatible(palette.pack, hostVersion)) throw new ThemeSettingsError('incompatible');
                }
                return { ...before, selection };
            });
        },
        pause(paused: boolean) {
            update(before => ({ ...before, paused }));
        },
        remove(key: string) {
            update(before => ({ ...before, packs: before.packs.filter(pack => pack.id !== key),
                directory: { ...before.directory, packs: before.directory.packs.filter(item => directoryThemeKey(item.pack.id) !== key) },
                selection: before.selection?.packId === key ? null : before.selection }));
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
