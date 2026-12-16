import { useEffect, useRef, useState } from 'preact/hooks';
import { Icon } from 'ui-kit/mark';
import { RuntimeInfo } from 'const/runtime-info';
import type { ThemePack } from 'extension-contract/theme-pack';
import { compareExtensionVersions } from 'extension-contract/versions';
import { ThemeDirectoryError, type ThemeDirectoryEntry, type VerifiedThemeDirectory } from 'extension-contract/theme-directory';
import { t } from '../../../i18n';
import { communityThemes, useCommunityThemes } from './theme-runtime';
import { downloadDirectoryTheme, openThemeDirectory, themeDirectoryAvailable } from './theme-directory-client';
import { themeSettingsError } from './theme-settings';

export interface DirectoryPreview {
    pack: ThemePack;
    entry: ThemeDirectoryEntry;
    directory: VerifiedThemeDirectory;
}

export function DirectoryBrowser({ beginPreview, onPreview }: {
    beginPreview(trigger: HTMLButtonElement): number;
    onPreview(preview: DirectoryPreview, generation: number): void;
}) {
    const state = useCommunityThemes();
    const [directory, setDirectory] = useState<VerifiedThemeDirectory>();
    const [query, setQuery] = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const request = useRef<AbortController>(undefined);
    useEffect(() => () => request.current?.abort(), []);

    if (!themeDirectoryAvailable()) return null;
    const run = async (action: (signal: AbortSignal) => Promise<void>) => {
        if (request.current) return;
        const active = new AbortController();
        request.current = active;
        setLoading(true);
        setError('');
        try { await action(active.signal); }
        catch (error) {
            if (!active.signal.aborted) setError(error instanceof ThemeDirectoryError ? themeSettingsError(error)
                : t('KeeWebX could not load the community directory. Try again or install a local theme.'));
        } finally {
            if (request.current === active && !active.signal.aborted) {
                request.current = undefined;
                setLoading(false);
            }
        }
    };
    const fetchDirectory = () => void run(async signal => {
        const verified = await openThemeDirectory(state.directory.checkpoint ?? undefined, signal);
        if (signal.aborted) return;
        communityThemes.acceptDirectory(verified);
        setDirectory(verified);
    });
    const preview = (entry: ThemeDirectoryEntry, trigger: HTMLButtonElement) => {
        if (!directory) return;
        const generation = beginPreview(trigger);
        void run(async signal => {
            if (directory.expiresAt <= Date.now()) throw new ThemeDirectoryError('expired', 'Refresh the directory.');
            const pack = await downloadDirectoryTheme(entry, directory, signal);
            if (!signal.aborted) onPreview({ pack, entry, directory }, generation);
        });
    };
    const search = query.trim().toLowerCase();
    const entries = directory?.entries.filter(entry => !state.directory.withdrawn.includes(entry.sha256) &&
        (entry.name + ' ' + entry.author).toLowerCase().includes(search)) ?? [];

    return <section class="extensions__import" aria-labelledby="directory-themes-heading">
        <div class="extensions__detail-icon"><Icon name="sun" size={21} /></div>
        <h2 id="directory-themes-heading">{t('Community directory')}</h2>
        <button type="button" class="pill extensions__catalog-button" disabled={loading} onClick={fetchDirectory}>
            {t(directory ? 'Refresh directory' : 'Browse community themes')}
        </button>
        {loading && <p role="status" class="muted">{t('Loading community themes…')}</p>}
        {error && <p role="alert" class="extension-error">{error}</p>}
        {directory && <>
            {directory.entries.length > 0 && <label class="vault-form__field">{t('Search themes')}
                <input class="input" type="search" value={query} onInput={event => setQuery(event.currentTarget.value)} />
            </label>}
            {entries.length ? <div class="extension-list">
                {entries.map(entry => {
                    const incompatible = entry.minHostVersion && compareExtensionVersions(RuntimeInfo.version, entry.minHostVersion) < 0;
                    return <button key={entry.id} type="button" disabled={loading || !!incompatible}
                        onClick={event => preview(entry, event.currentTarget)}>
                        <Icon name="sun" size={18} />
                        <span><strong>{entry.name}</strong><small class="muted">{entry.author}</small></span>
                        {incompatible && <small class="extension-label">{t('Requires an app update')}</small>}
                    </button>;
                })}
            </div> : <p class="muted">{t('No matching community themes')}</p>}
        </>}
    </section>;
}
