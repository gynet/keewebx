import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { Icon } from 'ui-kit/mark';
import { RuntimeInfo } from 'const/runtime-info';
import type { ThemePack } from 'extension-contract/theme-pack';
import { InstalledCoreExtensions } from '../core-extensions/installed';
import { PromptDialog } from '../prompt-dialog';
import { t } from '../i18n';
import { ThemePreview } from './theme-preview';
import { communityThemes, useCommunityThemes } from './theme-runtime';
import { readThemeFile } from './theme-store';
import { themeSettingsError } from './theme-settings';
import './extension-manager.css';

type View = 'installed' | 'browse';

export function ExtensionManager({ browseRequest, connect, onAppearance, onStorage, onLocalFiles }: {
    browseRequest: number;
    connect: ComponentChildren;
    onAppearance(): void;
    onStorage(): void;
    onLocalFiles(): void;
}) {
    const state = useCommunityThemes();
    const [view, setView] = useState<View>('installed');
    const [selectedId, setSelectedId] = useState<string>();
    const [filePack, setFilePack] = useState<ThemePack>();
    const [drilldown, setDrilldown] = useState(false);
    const [error, setError] = useState('');
    const [remove, setRemove] = useState<ThemePack>();
    const manager = useRef<HTMLDivElement>(null);
    const browseButton = useRef<HTMLButtonElement>(null);
    const upload = useRef<HTMLInputElement>(null);
    const returnTo = useRef<HTMLElement>();
    const packHeading = useRef<HTMLHeadingElement>(null);
    const importGeneration = useRef(0);
    const previousBrowseRequest = useRef(0);

    const selectView = (next: View) => {
        if (next === view) return;
        importGeneration.current++;
        setView(next);
        setSelectedId(undefined);
        setFilePack(undefined);
        setDrilldown(false);
        setError('');
    };
    useEffect(() => {
        if (browseRequest === previousBrowseRequest.current) return;
        previousBrowseRequest.current = browseRequest;
        selectView('browse');
        requestAnimationFrame(() => browseButton.current?.focus());
    }, [browseRequest]);
    useEffect(() => () => { importGeneration.current++; }, []);

    const focusDetail = (target: () => HTMLElement | null) => {
        requestAnimationFrame(() => {
            manager.current?.closest('main')?.scrollTo({ top: 0 });
            target()?.focus({ preventScroll: true });
        });
    };

    const back = () => {
        setDrilldown(false);
        setSelectedId(undefined);
        setFilePack(undefined);
        setError('');
        requestAnimationFrame(() => {
            const target = returnTo.current?.isConnected ? returnTo.current : browseButton.current;
            target?.focus();
        });
    };
    const handle = (action: () => void) => {
        try {
            action();
            setError('');
        } catch (error) { setError(themeSettingsError(error)); }
    };
    const fileSelected = async (file?: File) => {
        if (!file) return;
        const generation = ++importGeneration.current;
        setFilePack(undefined);
        setDrilldown(false);
        setError('');
        try {
            const pack = await readThemeFile(file, RuntimeInfo.version);
            if (generation !== importGeneration.current) return;
            setFilePack(pack);
            setDrilldown(true);
            focusDetail(() => packHeading.current);
        } catch (error) {
            if (generation === importGeneration.current) setError(themeSettingsError(error));
        }
    };
    const selected = state.packs.find(pack => pack.id === selectedId);
    const preview = view === 'browse' ? filePack : selected;
    const existing = filePack && state.packs.find(pack => pack.id === filePack.id);

    return <div ref={manager} class="extensions" data-detail-open={drilldown && (view === 'installed' || preview) ? 'true' : undefined}>
        <div class="extensions__top">
            <nav class="extension-segments" aria-label={t('Extension views')}>
                <button type="button" aria-pressed={view === 'installed'} onClick={() => selectView('installed')}>{t('Installed')}</button>
                <button ref={browseButton} type="button" aria-pressed={view === 'browse'} onClick={() => selectView('browse')}>{t('Browse')}</button>
            </nav>
            {(state.packs.length > 0 || state.paused) && <button type="button" class="pill extensions__pause"
                onClick={() => handle(() => communityThemes.pause(!state.paused))}>
                {state.paused ? t('Resume community extensions') : t('Pause community extensions')}
            </button>}
        </div>
        {state.paused && <p class="extensions__notice" role="status">{t('Community extensions are paused.')}</p>}
        {error && <p class="extension-error" role="alert">{error}</p>}
        <div class="extensions__layout">
            <div class="extensions__list">
                {view === 'installed' ? <>
                    <InstalledCoreExtensions onAppearance={onAppearance} onStorage={onStorage} onLocalFiles={onLocalFiles}
                        onConnect={button => {
                            returnTo.current = button;
                            setSelectedId(undefined);
                            setDrilldown(true);
                            setError('');
                            focusDetail(() => document.getElementById('core-connect-settings'));
                        }} />
                    {state.packs.length > 0 && <section aria-labelledby="community-themes-heading">
                        <h2 id="community-themes-heading" class="group-title">{t('Community themes')}</h2>
                        <div class="extension-list">
                            {state.packs.map(pack => <button key={pack.id} type="button" class="extension-list__item"
                                aria-pressed={selectedId === pack.id} onClick={event => {
                                    returnTo.current = event.currentTarget;
                                    setSelectedId(pack.id);
                                    setDrilldown(true);
                                    setError('');
                                    focusDetail(() => packHeading.current);
                                }}>
                                <Icon name="sun" size={18} />
                                <span><strong>{pack.name}</strong><small class="muted">{pack.author}</small></span>
                                {state.selection?.packId === pack.id && !state.paused && <small class="extension-label">{t('Applied')}</small>}
                            </button>)}
                        </div>
                    </section>}
                </> : <section class="extensions__import" aria-labelledby="local-theme-heading">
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
            </div>
            {view === 'installed' && <section class="extensions__detail extensions__detail--connect" hidden={!!preview}>
                {drilldown && !preview && <button type="button" class="extensions__back link" onClick={back}>
                    <Icon name="back" size={16} /> {t('Back to extensions')}
                </button>}
                {connect}
            </section>}
            {preview && <section class="extensions__detail" aria-labelledby="theme-pack-heading">
                {drilldown && <button type="button" class="extensions__back link" onClick={back}>
                    <Icon name="back" size={16} /> {t('Back to extensions')}
                </button>}
                <ThemePackDetails key={preview.id + '/' + preview.version} pack={preview} heading={packHeading}
                    defaultPair={state.selection?.packId === preview.id ? state.selection.pairId : undefined}
                    activePair={!state.paused && state.selection?.packId === preview.id ? state.selection.pairId : undefined}
                    paused={state.paused} incoming={view === 'browse'} update={!!existing}
                    onCancel={back}
                    onInstall={pairId => handle(() => {
                        communityThemes.install(preview, pairId);
                        selectView('installed');
                        setSelectedId(preview.id);
                        setDrilldown(true);
                        focusDetail(() => packHeading.current);
                    })}
                    onApply={pairId => handle(() => communityThemes.select({ packId: preview.id, pairId }))}
                    onDisable={() => handle(() => communityThemes.select(null))}
                    onRemove={() => setRemove(preview)} />
            </section>}
        </div>
        {remove && <PromptDialog title={t('Remove theme pack?')} icon="trash" confirmLabel={t('Remove')}
            cancel={() => setRemove(undefined)} getReturnFocus={() => browseButton.current}
            confirm={() => handle(() => {
                communityThemes.remove(remove.id);
                setRemove(undefined);
                back();
            })}>
            <p>{t('Remove {} from this browser?', remove.name)}</p>
            {error && <p class="extension-error" role="alert">{error}</p>}
        </PromptDialog>}
    </div>;
}

function ThemePackDetails({ pack, heading, defaultPair, activePair, paused, incoming, update, onCancel, onInstall, onApply, onDisable, onRemove }: {
    pack: ThemePack;
    heading: { current: HTMLHeadingElement | null };
    defaultPair?: string;
    activePair?: string;
    paused: boolean;
    incoming: boolean;
    update: boolean;
    onCancel(): void;
    onInstall(pairId?: string): void;
    onApply(pairId: string): void;
    onDisable(): void;
    onRemove(): void;
}) {
    const [pairId, setPairId] = useState(defaultPair);
    const pair = pack.contributes.find(theme => theme.id === pairId) ?? pack.contributes[0];
    return <>
        <div class="extensions__detail-heading">
            <div class="extensions__detail-icon"><Icon name="sun" size={23} /></div>
            <div>
                <h2 id="theme-pack-heading" ref={heading} tabIndex={-1}>{pack.name}</h2>
                <p class="muted">{pack.author} · {pack.version}</p>
            </div>
            <span class="extension-label">{t('Local file')}</span>
        </div>
        {pack.contributes.length > 1 && <label class="theme-preview__picker">{t('Palette')}
            <select class="plain-select" value={pair.id} onChange={event => setPairId(event.currentTarget.value)}>
                {pack.contributes.map(theme => <option key={theme.id} value={theme.id}>{theme.name}</option>)}
            </select>
        </label>}
        <ThemePreview pair={pair} />
        <dl class="extensions__metadata">
            <div><dt>{t('Permissions')}</dt><dd>{t('Workspace colors')}</dd></div>
            <div><dt>{t('License')}</dt><dd>{pack.license}</dd></div>
        </dl>
        <div class="extensions__actions">
            {incoming ? <>
                {!paused && <button type="button" class="pill pill--primary" onClick={() => onInstall(pair.id)}>
                    {update ? t('Update and apply') : t('Install and apply')}
                </button>}
                <button type="button" class={'pill' + (paused ? ' pill--primary' : '')} onClick={() => onInstall()}>
                    {update ? t('Install update') : t('Install theme')}
                </button>
                <button type="button" class="pill" onClick={onCancel}>{t('Cancel')}</button>
            </> : <>
                {activePair === pair.id
                    ? <button type="button" class="pill" onClick={onDisable}>{t('Use built-in theme')}</button>
                    : <button type="button" class="pill pill--primary" disabled={paused} onClick={() => onApply(pair.id)}>{t('Apply theme')}</button>}
                <button type="button" class="pill pill--danger" onClick={onRemove}>{t('Remove')}</button>
            </>}
        </div>
    </>;
}
