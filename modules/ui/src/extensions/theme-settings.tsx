import { useState } from 'preact/hooks';
import { ExtensionDataError } from 'extension-contract/strict-json';
import { t } from '../i18n';
import { communityThemes, useCommunityThemes } from './theme-runtime';
import { ThemeSettingsError } from './theme-store';

export function themeSettingsError(error: unknown) {
    if (error instanceof ExtensionDataError) {
        switch (error.code) {
            case 'size': return t('Choose a theme pack under 128 KB.');
            case 'json': return t('This file is not a valid JSON theme pack.');
            case 'version': return t('The pack version is invalid or requires a newer KeeWebX.');
            case 'contrast': return t('The theme colors need stronger contrast.');
            default: return t('This file contains unsupported theme data.');
        }
    }
    if (error instanceof ThemeSettingsError) {
        switch (error.code) {
            case 'different-author': return t('An installed pack uses this ID with a different author.');
            case 'old-version': return t('A newer version of this theme pack is installed.');
            case 'same-version': return t('The installed version has different content. Choose a newer version.');
            case 'limit': return t('Remove a theme pack to make room for this one.');
            case 'missing': return t('This theme is no longer installed.');
        }
    }
    return t('KeeWebX could not save this change in browser storage.');
}

export function AppearanceExtensionThemes({ onBrowse }: { onBrowse(): void }) {
    const state = useCommunityThemes();
    const [error, setError] = useState('');
    const choices = state.packs.flatMap(pack => pack.contributes.map(pair => ({
        key: pack.id + '/' + pair.id, label: pair.name, selection: { packId: pack.id, pairId: pair.id }
    })));
    const selected = choices.find(choice =>
        choice.selection.packId === state.selection?.packId && choice.selection.pairId === state.selection?.pairId);
    return <>
        {choices.length > 0 && <label class="cardlist__row">
            <span>{t('Vault workspace theme')}</span>
            <select class="plain-select" value={state.paused ? '' : selected?.key ?? ''} disabled={state.paused}
                onChange={event => {
                    try {
                        communityThemes.select(choices.find(choice => choice.key === event.currentTarget.value)?.selection ?? null);
                        setError('');
                    } catch (error) { setError(themeSettingsError(error)); }
                }}>
                <option value="">{t('Built-in theme')}</option>
                {choices.map(choice => <option key={choice.key} value={choice.key}>{choice.label}</option>)}
            </select>
        </label>}
        <button type="button" class="cardlist__row settings__shortcut" onClick={onBrowse}>{t('Browse themes')}</button>
        {error && <p class="extension-error" role="alert">{error}</p>}
    </>;
}
