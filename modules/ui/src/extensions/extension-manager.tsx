import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Icon } from 'ui-kit/mark';
import { RuntimeInfo } from 'const/runtime-info';
import type { AppModel } from 'models/app-model';
import { isThemePackCompatible, type ThemePack } from 'extension-contract/theme-pack';
import type { BrowserConnectionControl, ExtensionSessionsApi } from './core/connect';
import { CoreExtensionSettings, InstalledCoreExtensions, type CoreExtensionId, type ExtensionRoute } from './installed-core';
import { PromptDialog } from '../prompt-dialog';
import { t } from '../i18n';
import { ThemePackDetails } from './core/themes/theme-pack-details';
import { canBrowseThemes, communityThemes, themePackImportEnabled, useCommunityThemes } from './core/themes/theme-runtime';
import { directoryThemeKey, installedThemes, readThemeFile } from './core/themes/theme-store';
import { themeSettingsError } from './core/themes/theme-settings';
import { DirectoryBrowser, type DirectoryPreview } from './core/themes/directory-browser';
import { BackupHistory } from './core/backup-history/backup-history';
import { BackupHistoryEntry } from './core/backup-history/backup-history-entry';
import './extension-manager.css';

type View = 'installed' | 'browse';
type Selection = { kind: 'core'; id: CoreExtensionId } | { kind: 'theme'; key: string } |
    { kind: 'preview'; item: ThemePack | DirectoryPreview } | { kind: 'backup' };

export function ExtensionManager({ model, initialRoute, sessions, control, pageTitle }: {
    model: AppModel;
    initialRoute: ExtensionRoute;
    sessions?: ExtensionSessionsApi;
    control: BrowserConnectionControl;
    pageTitle: { current: HTMLHeadingElement | null };
}) {
    const state = useCommunityThemes();
    const [view, setView] = useState<View>(initialRoute === 'browse' ? 'browse' : 'installed');
    const [selection, setSelection] = useState<Selection | undefined>(() =>
        initialRoute === 'installed' || initialRoute === 'browse' ? undefined : { kind: 'core', id: initialRoute });
    const [error, setError] = useState('');
    const [remove, setRemove] = useState<{ key: string; name: string }>();
    const installedButton = useRef<HTMLButtonElement>(null);
    const browseButton = useRef<HTMLButtonElement>(null);
    const upload = useRef<HTMLInputElement>(null);
    const returnTo = useRef<HTMLButtonElement>(undefined);
    const detail = useRef<HTMLElement>(null);
    const archiveHeading = useRef<HTMLHeadingElement>(null);
    const importGeneration = useRef(0);

    useLayoutEffect(() => {
        (detail.current ?? pageTitle.current)?.focus({ preventScroll: true });
        return () => { importGeneration.current++; };
    }, []);

    const selectView = (next: View) => {
        importGeneration.current++;
        setView(next);
        setSelection(undefined);
        setError('');
    };
    const showDetail = (next: Selection, trigger?: HTMLButtonElement) => {
        if (trigger) returnTo.current = trigger;
        setSelection(next);
        setError('');
        requestAnimationFrame(() => detail.current?.focus());
    };
    const back = () => {
        importGeneration.current++;
        setSelection(undefined);
        setError('');
        requestAnimationFrame(() => {
            const target = returnTo.current;
            (target?.isConnected ? target : view === 'browse' ? browseButton.current : installedButton.current)?.focus();
        });
    };
    const handle = (action: () => void) => {
        try {
            action();
            setError('');
        } catch (error) { setError(themeSettingsError(error)); }
    };
    const fileSelected = async (file?: File) => {
        if (!themePackImportEnabled || !file) return;
        const generation = ++importGeneration.current;
        setSelection(undefined);
        setError('');
        try {
            const pack = await readThemeFile(file, RuntimeInfo.version);
            if (generation === importGeneration.current) showDetail({ kind: 'preview', item: pack });
        } catch (error) {
            if (generation === importGeneration.current) setError(themeSettingsError(error));
        }
    };

    const installed = installedThemes(state);
    const showCommunityControls = installed.length > 0 || (state.paused && canBrowseThemes());
    const coreId = selection?.kind === 'core' ? selection.id : undefined;
    const selected = selection?.kind === 'theme' ? installed.find(item => item.key === selection.key) : undefined;
    const incoming = selection?.kind === 'preview' ? selection.item : undefined;
    const catalog = incoming && 'entry' in incoming ? incoming : undefined;
    const preview = catalog?.pack ?? (incoming && !('entry' in incoming) ? incoming : selected?.pack);
    const previewKey = catalog ? directoryThemeKey(catalog.pack.id) : selected?.key ?? preview?.id;
    const archiveOpen = selection?.kind === 'backup';
    const headingId = coreId ? 'core-extension-heading' : archiveOpen ? 'backup-history-heading' : preview && previewKey ? 'theme-pack-heading' : undefined;

    return <div class="extensions" data-view={view} data-detail-open={headingId ? 'true' : undefined}>
        <div class="extensions__top">
            <nav class="extension-segments" aria-label={t('Extension views')}>
                <button ref={installedButton} type="button" aria-pressed={view === 'installed'}
                    onClick={() => selectView('installed')}>{t('Installed')}</button>
                <button ref={browseButton} type="button" aria-pressed={view === 'browse'}
                    onClick={() => selectView('browse')}>{t('Browse')}</button>
            </nav>
            {showCommunityControls && <button type="button" class="pill extensions__pause"
                onClick={() => handle(() => communityThemes.pause(!state.paused))}>
                {state.paused ? t('Resume community extensions') : t('Pause community extensions')}
            </button>}
        </div>
        {showCommunityControls && state.paused && <p class="extensions__notice" role="status">{t('Community extensions are paused.')}</p>}
        {error && <p class="extension-error" role="alert">{error}</p>}
        <div class="extensions__layout">
            <div class="extensions__list">
                {view === 'installed' ? <>
                    <InstalledCoreExtensions model={model} selected={coreId}
                        onSelect={(id, trigger) => showDetail({ kind: 'core', id }, trigger)} />
                    {installed.length > 0 && <section aria-labelledby="community-themes-heading">
                        <h2 id="community-themes-heading" class="group-title">{t('Community themes')}</h2>
                        <div class="extension-list">
                            {installed.map(item => <button key={item.key} type="button" class="extension-list__item"
                                aria-pressed={selected?.key === item.key}
                                onClick={event => showDetail({ kind: 'theme', key: item.key }, event.currentTarget)}>
                                <span class="extension-list__icon"><Icon name="sun" size={18} /></span>
                                <span><strong>{item.pack.name}</strong><small class="muted">{item.pack.author}</small></span>
                                {item.withdrawn ? <small class="extension-label">{t('Withdrawn')}</small>
                                    : state.selection?.packId === item.key && !state.paused &&
                                        isThemePackCompatible(item.pack, RuntimeInfo.version) && <small class="extension-label">{t('Applied')}</small>}
                            </button>)}
                        </div>
                    </section>}
                </> : <>
                    <DirectoryBrowser beginPreview={trigger => {
                        returnTo.current = trigger;
                        setSelection(undefined);
                        setError('');
                        return ++importGeneration.current;
                    }} onPreview={(preview, generation) => {
                        if (generation === importGeneration.current) showDetail({ kind: 'preview', item: preview });
                    }} />
                    {themePackImportEnabled && <section class="extensions__import" aria-labelledby="local-theme-heading">
                        <div class="extensions__detail-icon"><Icon name="file-lock" size={21} /></div>
                        <h2 id="local-theme-heading">{t('Install from a file')}</h2>
                        <p class="muted">{t('Preview a KeeWebX theme pack before installing it.')}</p>
                        <input ref={upload} type="file" hidden accept=".json,application/json"
                            aria-label={t('Theme pack file')} onChange={event => {
                                const file = event.currentTarget.files?.[0];
                                event.currentTarget.value = '';
                                void fileSelected(file);
                            }} />
                        <button type="button" class="pill pill--primary" onClick={event => {
                            returnTo.current = event.currentTarget;
                            upload.current?.click();
                        }}>{t('Choose theme file')}</button>
                    </section>}
                    <BackupHistoryEntry model={model} selected={archiveOpen} onOpen={trigger => {
                        importGeneration.current++;
                        showDetail({ kind: 'backup' }, trigger);
                    }} />
                    <p class="extensions__empty muted">{t('No additional extensions available.')}</p>
                </>}
            </div>
            {headingId && <section class="extensions__detail" ref={detail} aria-labelledby={headingId} tabIndex={-1}>
                <button type="button" class="extensions__back link" onClick={back}>
                    <Icon name="back" size={16} /> {t('Back to extensions')}
                </button>
                {coreId && <CoreExtensionSettings key={coreId} id={coreId} model={model} sessions={sessions} control={control}
                    onManageLocalFile={() => showDetail({ kind: 'core', id: 'core.storage.local-file' })}
                    onBrowse={() => {
                        selectView('browse');
                        requestAnimationFrame(() => browseButton.current?.focus());
                    }} />}
                {preview && previewKey && <ThemePackDetails key={previewKey + '/' + preview.version} pack={preview}
                    publisher={catalog?.entry.publisher ?? selected?.entry?.publisher}
                    compatible={isThemePackCompatible(preview, RuntimeInfo.version)}
                    withdrawn={selected?.withdrawn ?? (!!catalog && state.directory.withdrawn.includes(catalog.entry.sha256))}
                    defaultPair={state.selection?.packId === previewKey ? state.selection.pairId : undefined}
                    activePair={!state.paused && state.selection?.packId === previewKey ? state.selection.pairId : undefined}
                    paused={state.paused} incoming={!!incoming} update={installed.some(item => item.key === previewKey)}
                    onCancel={back}
                    onInstall={pairId => handle(() => {
                        if (catalog) communityThemes.installDirectory(preview, catalog.entry, catalog.directory, pairId);
                        else communityThemes.install(preview, pairId);
                        selectView('installed');
                        showDetail({ kind: 'theme', key: previewKey });
                    })}
                    onApply={pairId => handle(() => communityThemes.select({ packId: previewKey, pairId }))}
                    onDisable={() => handle(() => communityThemes.select(null))}
                    onRemove={() => setRemove({ key: previewKey, name: preview.name })} />}
                {archiveOpen && <BackupHistory model={model} heading={archiveHeading} />}
            </section>}
        </div>
        {remove && <PromptDialog title={t('Remove theme pack?')} icon="trash" confirmLabel={t('Remove')}
            cancel={() => setRemove(undefined)} getReturnFocus={() => detail.current}
            confirm={() => handle(() => {
                communityThemes.remove(remove.key);
                setRemove(undefined);
                back();
            })}>
            <p>{t('Remove {} from this browser?', remove.name)}</p>
            {error && <p class="extension-error" role="alert">{error}</p>}
        </PromptDialog>}
    </div>;
}
